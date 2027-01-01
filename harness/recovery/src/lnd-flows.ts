/**
 * Shared regtest LND flows for the recovery drills: funding, channel
 * opening, and readiness polls against compose nodes. Regtest only.
 */
import {
  AddressType,
  ConnectPeerRequest,
  GenSeedRequest,
  GetInfoRequest,
  ListChannelsRequest,
  NewAddressRequest,
  OpenChannelRequest,
  WalletBalanceRequest,
  type ChannelPoint,
  type LightningClient,
} from '@sovereign/litd-proto';

import {
  bitcoinSendTo,
  getBlockchainInfo,
  mineBlocks,
  waitForMempoolNonEmpty,
  waitForTxInMempool,
} from '@sovereign/harness-regtest';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The WalletUnlocker call waitUnlockerReady needs (the generated client satisfies it). */
export interface SeedGenerator {
  genSeed(input: GenSeedRequest): { readonly response: Promise<{ readonly cipherSeedMnemonic: string[] }> };
}

/**
 * Waits until a (re)started lnd accepts WalletUnlocker calls and returns a
 * fresh seed from it. Right after a restart lnd's RPC state is
 * waitingToStart and every call but the State service fails with "waiting
 * to start, RPC services not available". On LND 0.22 the TLS cert that
 * waitForContainerCert watches for can appear before that state ends, so a
 * GenSeed straight after it can fail. GenSeed has no side effects, so only
 * that refusal is retried; any other error is thrown at once.
 */
export async function waitUnlockerReady(unlocker: SeedGenerator, what: string, timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return (await unlocker.genSeed(GenSeedRequest.create({})).response).cipherSeedMnemonic;
    } catch (err) {
      const waiting = err instanceof Error && /waiting to start, RPC services not available/.test(err.message);
      if (!waiting) throw err;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what} to accept WalletUnlocker calls: ${err.message}`);
      await sleep(500);
    }
  }
}

/** Polls until `isDone` holds, else throws with `what`. */
export async function poll<T>(
  fn: () => Promise<T>,
  isDone: (value: T) => boolean,
  what: string,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (isDone(value)) return value;
    } catch (err) {
      lastErr = err;
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${what}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (Date.now() > deadline) {
      if (lastErr !== undefined) {
        throw new Error(`timed out waiting for ${what}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
      }
      throw new Error(`timed out waiting for ${what}`);
    }
    await sleep(1000);
  }
}

/** Waits until a LightningClient is fully serving: GetInfo answers and a non-whitelisted call succeeds. */
export async function waitNodeReady(client: LightningClient, what: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  await poll(
    async () => client.getInfo(GetInfoRequest.create({})).response,
    (info) => info.identityPubkey.length > 0,
    `${what} GetInfo to answer`,
    timeoutMs,
  );
  // GetInfo is whitelisted: lnd answers it before its RPC server finishes
  // starting, and a non-whitelisted call in that window fails with "waiting
  // to start, RPC services not available" (seen in CI on NewAddress right
  // after a fresh init). Ready means a non-whitelisted call succeeds too.
  await poll(
    async () => (await client.walletBalance(WalletBalanceRequest.create({})).response).confirmedBalance,
    () => true,
    `${what} full RPC service (WalletBalance)`,
    Math.max(1_000, deadline - Date.now()),
  );
}

/**
 * Funds a node's on-chain wallet from the harness bitcoind wallet. Only
 * proceeds once the node has synced to the chain tip — a balance poll that
 * races the sync expires before the funding tx is ever scanned (the proven
 * sync-gate pattern from the sidecar suite).
 */
export async function fundFromHarness(
  client: LightningClient,
  amountBtc: number,
  what: string,
): Promise<void> {
  const tip = (await getBlockchainInfo()).blocks;
  await poll(
    async () => client.getInfo(GetInfoRequest.create({})).response,
    (info) => info.syncedToChain && info.blockHeight >= tip - 2,
    `${what} chain sync (target height ~${tip})`,
    240_000,
  );
  const address = (
    await client.newAddress(NewAddressRequest.create({ type: AddressType.WITNESS_PUBKEY_HASH }))
  ).response.address;
  const txid = await bitcoinSendTo(address, amountBtc);
  await waitForTxInMempool(txid);
  await mineBlocks(3);
  await poll(
    async () => (await client.walletBalance(WalletBalanceRequest.create({})).response).confirmedBalance,
    (confirmed) => confirmed >= BigInt(Math.round(amountBtc * 1e8 * 0.99)),
    `${what} confirmed wallet balance >= ${amountBtc} BTC`,
    120_000,
  );
}

/**
 * Connects `payer` to `payee` (host as reachable from the payer's container,
 * e.g. 'lnd-bob:9735'), opens `amountSat` to it, and waits for the channel
 * to go active. Returns the funding ChannelPoint (reused for force-close).
 */
export async function openChannelActive(
  payer: LightningClient,
  payeePubKeyHex: string,
  payeeHost: string,
  amountSat: number,
): Promise<ChannelPoint> {
  await payer.connectPeer(
    ConnectPeerRequest.create({ addr: { pubkey: payeePubKeyHex, host: payeeHost } }),
  ).response;
  // LND 0.22 refuses OpenChannel ("channels cannot be created before the
  // wallet is fully synced") while its wallet catches up with freshly mined
  // blocks, even after GetInfo reported synced. Wait for the wallet at the
  // bitcoind tip, then retry the open on that refusal only: lnd checks it
  // before any funding, so a refused open has no side effects.
  const tip = (await getBlockchainInfo()).blocks;
  await poll(
    async () => payer.getInfo(GetInfoRequest.create({})).response,
    (info) => info.walletSynced && info.blockHeight >= tip,
    `payer wallet synced to the chain tip (${tip})`,
    120_000,
  );
  const openDeadline = Date.now() + 60_000;
  let channelPoint: ChannelPoint;
  for (;;) {
    try {
      channelPoint = (
        await payer
          .openChannelSync(
            OpenChannelRequest.create({
              nodePubkey: Uint8Array.from(Buffer.from(payeePubKeyHex, 'hex')),
              localFundingAmount: BigInt(amountSat),
            }),
          )
          .response
      );
      break;
    } catch (err) {
      const syncing = err instanceof Error && /channels cannot be created before the wallet is fully synced/.test(err.message);
      if (!syncing || Date.now() > openDeadline) throw err;
      await sleep(500);
    }
  }
  await mineBlocks(3);
  await poll(
    async () => (await payer.listChannels(ListChannelsRequest.create({}))).response.channels,
    (channels) => channels.some((c) => c.active),
    `the new ${amountSat}-sat channel to activate`,
    120_000,
  );
  return channelPoint;
}

/** Waits for any transaction to hit the mempool (unilateral close broadcast). */
export async function waitForCloseBroadcast(timeoutMs: number): Promise<void> {
  await waitForMempoolNonEmpty(1, timeoutMs);
}

/** Polls a node's wallet for a confirmed on-chain balance target. */
export async function awaitOnchainFunds(
  client: LightningClient,
  targetSat: bigint,
  what: string,
  timeoutMs: number,
): Promise<bigint> {
  return poll(
    async () => {
      // Mining in batches keeps the CSV wait fast; 20 blocks ≈ a second.
      await mineBlocks(20);
      return (await client.walletBalance(WalletBalanceRequest.create({})).response).confirmedBalance;
    },
    (confirmed) => confirmed >= targetSat,
    what,
    timeoutMs,
  );
}
