import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  AddressType,
  CloseChannelRequest,
  ConnectPeerRequest,
  GenSeedRequest,
  GetInfoRequest,
  InitWalletRequest,
  ListChannelsRequest,
  NewAddressRequest,
  OpenChannelRequest,
  SendCoinsRequest,
  WalletBalanceRequest,
  type LightningClient,
} from '@sovereign/litd-proto';
import {
  ALICE,
  ALICE_P2P_PORT,
  BTCD_FILTER_PORT,
  bootstrapHarness,
  bitcoinSendTo,
  getBlockchainInfo,
  getNewAddress,
  getNodeInfo,
  HARNESS_WALLET_PASSWORD,
  mineBlocks,
  waitForMempoolNonEmpty,
  waitForTxInMempool,
} from '@sovereign/harness-regtest';

import {
  connectionOptionsFromConfig,
  createLightningClient,
  createWalletUnlockerClient,
  launchLitdSidecar,
  probeRpcReady,
  waitForServices,
  type LaunchedLitd,
  type LitdConnectionOptions,
} from '../index.js';
import { retryWhileWalletSyncing, sidecarBinaryPath, sleep } from './helpers.js';

// The full money-flow suite against a REAL litd sidecar binary on the
// regtest harness. Regtest only — this file must never target mainnet.

let launched: LaunchedLitd | undefined;
let conn: LitdConnectionOptions | undefined;
let client: LightningClient | undefined;
let dataDir: string | undefined;
let mnemonic: string[] = [];

async function poll<T>(fn: () => Promise<T>, isDone: (value: T) => boolean, what: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (isDone(value)) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await sleep(1000);
  }
}

beforeAll(async () => {
  await bootstrapHarness();

  dataDir = mkdtempSync(path.join(os.tmpdir(), 'litd-sidecar-'));
  launched = await launchLitdSidecar({
    binaryPath: sidecarBinaryPath(),
    options: {
      network: 'regtest',
      dataDir,
      backend: { kind: 'neutrino', peers: [`127.0.0.1:${BTCD_FILTER_PORT}`] },
    },
  });
  conn = connectionOptionsFromConfig(launched.config);
  await probeRpcReady(conn, 60_000);

  // Wallet create through the sidecar's own unlocker (aezeed).
  const unlocker = await createWalletUnlockerClient(conn);
  const seed = await unlocker.genSeed(GenSeedRequest.create({})).response;
  mnemonic = seed.cipherSeedMnemonic;
  await unlocker
    .initWallet(
      InitWalletRequest.create({
        walletPassword: Buffer.from(HARNESS_WALLET_PASSWORD, 'utf8'),
        cipherSeedMnemonic: mnemonic,
        aezeedPassphrase: new Uint8Array(0),
        recoveryWindow: 0,
        statelessInit: false,
      }),
    )
    .response;
  // After InitWallet, the Lightning sub-server registers asynchronously —
  // the same startup window the launcher gate covers pre-init. Wait for it
  // to actually serve before handing the client to the tests.
  await waitForServices(conn, 'lightning', 60_000);
  client = await createLightningClient(conn);
}, 240_000);

afterAll(async () => {
  await launched?.stop();
  if (dataDir !== undefined) {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

describe('litd sidecar on the regtest harness', () => {
  it('created a 24-word aezeed wallet through its unlocker', () => {
    expect(mnemonic.length).toBe(24);
  });

  it('refuses a second InitWallet (wallet already exists)', async () => {
    const unlocker = await createWalletUnlockerClient(conn!);
    await expect(
      unlocker
        .initWallet(
          InitWalletRequest.create({
            walletPassword: Buffer.from(HARNESS_WALLET_PASSWORD, 'utf8'),
            cipherSeedMnemonic: mnemonic,
            aezeedPassphrase: new Uint8Array(0),
            recoveryWindow: 0,
            statelessInit: false,
          }),
        )
        .response,
    ).rejects.toThrow(/already/i);
  });

  it('syncs the regtest chain over Neutrino (BIP157 via the pinned btcd)', async () => {
    const bitcoinBlocks = (await getBlockchainInfo()).blocks;
    const info = await poll(
      () => client!.getInfo(GetInfoRequest.create({})).response,
      (i) => i.syncedToChain && i.blockHeight >= bitcoinBlocks - 2,
      `Neutrino sync (target height ~${bitcoinBlocks})`,
      180_000,
    );
    expect(info.syncedToChain).toBe(true);
    expect(info.blockHeight).toBeGreaterThanOrEqual(bitcoinBlocks - 2);
  });

  it('receives confirmed on-chain funds', async () => {
    const address = (await client!.newAddress(NewAddressRequest.create({ type: AddressType.WITNESS_PUBKEY_HASH })))
      .response.address;
    expect(address).toBeTruthy();
    await bitcoinSendTo(address, 0.5);
    await mineBlocks(6);
    const balance = await poll(
      async () => (await client!.walletBalance(WalletBalanceRequest.create({})).response).confirmedBalance,
      (confirmed) => confirmed >= 50_000_000n,
      'confirmed balance >= 0.5 BTC',
      120_000,
    );
    expect(balance).toBeGreaterThanOrEqual(50_000_000n);
  });

  it('sends on-chain funds with a returned txid', async () => {
    const before = (await client!.walletBalance(WalletBalanceRequest.create({})).response).confirmedBalance;
    const destination = await getNewAddress();
    const txid = (
      await client!
        .sendCoins(
          SendCoinsRequest.create({
            addr: destination,
            amount: 10_000_000n, // 0.1 BTC in sats
            satPerVbyte: 2n,
          }),
        )
        .response
    ).txid;
    expect(txid).toMatch(/^[0-9a-f]{64}$/);
    // The broadcast travels litd → btcd → bitcoind asynchronously; SendCoins
    // returns before bitcoind has the tx. Wait for the relay to land, then
    // mine — otherwise the generated blocks miss the tx and the wallet's
    // change stays unconfirmed (the channel test would then see zero
    // confirmed funds).
    await waitForTxInMempool(txid);
    await mineBlocks(6);
    const after = await poll(
      async () => (await client!.walletBalance(WalletBalanceRequest.create({})).response).confirmedBalance,
      (confirmed) => before - confirmed >= 10_000_000n,
      'balance to drop by >= 0.1 BTC',
      120_000,
    );
    expect(before - after).toBeGreaterThanOrEqual(10_000_000n);
  });

  it('opens and closes a channel to lnd-alice', async () => {
    // The send test mined blocks that confirm the wallet's change, but the
    // Neutrino wallet may still be processing them (cfilters + rescan) when
    // this test starts — openChannelSync requires CONFIRMED outputs and sees
    // zero until the rescan lands. Poll before touching the channel flow.
    await poll(
      async () => (await client!.walletBalance(WalletBalanceRequest.create({})).response).confirmedBalance,
      (confirmed) => confirmed >= 1_000_000n,
      'confirmed balance >= channel funding amount',
      180_000,
    );

    const alice = await getNodeInfo(ALICE);

    // Connect the sidecar to alice's published P2P port.
    await client!
      .connectPeer(
        ConnectPeerRequest.create({
          addr: { pubkey: alice.identityPubkey, host: `127.0.0.1:${ALICE_P2P_PORT}` },
        }),
      )
      .response;

    // LND 0.22 refuses OpenChannel until its wallet has caught up with the
    // blocks the earlier tests mined. Wait for the wallet at the bitcoind
    // tip, then retry the open while LND still reports it syncing.
    const tip = (await getBlockchainInfo()).blocks;
    await poll(
      () => client!.getInfo(GetInfoRequest.create({})).response,
      (i) => i.walletSynced && i.blockHeight >= tip,
      `wallet synced to the chain tip (${tip})`,
      120_000,
    );

    // Open a 1M-sat channel; openChannelSync returns the funding ChannelPoint.
    const fundingPoint = await retryWhileWalletSyncing(
      'open channel to lnd-alice',
      () =>
        client!.openChannelSync(
          OpenChannelRequest.create({
            nodePubkey: Buffer.from(alice.identityPubkey, 'hex'),
            localFundingAmount: 1_000_000n,
            satPerVbyte: 5n,
          }),
        ).response,
      60_000,
    );
    // lnd returns the funding txid in the `fundingTxidBytes` oneof variant.
    if (fundingPoint.fundingTxid.oneofKind !== 'fundingTxidBytes') {
      throw new Error('openChannelSync returned no fundingTxidBytes');
    }
    // The funding broadcast also travels litd → btcd → bitcoind
    // asynchronously; mine only once it lands or the blocks miss it and the
    // channel never activates. LND byte-typed txids use wire (little-endian)
    // order — match both it and the big-endian hex bitcoind reports.
    const fundingBytes = fundingPoint.fundingTxid.fundingTxidBytes;
    const wireHex = Buffer.from(fundingBytes).toString('hex');
    const beHex = Buffer.from(fundingBytes).reverse().toString('hex');
    await waitForTxInMempool([wireHex, beHex]);
    await mineBlocks(6);

    const opened = await poll(
      async () => (await client!.listChannels(ListChannelsRequest.create({})).response).channels,
      (channels) => channels.some((c) => c.active && c.remotePubkey.toLowerCase() === alice.identityPubkey.toLowerCase()),
      'channel to become active',
      120_000,
    );
    const channel = opened.find((c) => c.active)!;
    expect(channel.channelPoint).toBeTruthy();

    // Cooperative close: consume the update stream in the background — the
    // chanClose update only arrives once the closing tx is MINED, so mining
    // must happen while the stream is open.
    const closeCall = client!.closeChannel(
      CloseChannelRequest.create({ channelPoint: fundingPoint, force: false }),
    );
    const closeDone = (async () => {
      for await (const update of closeCall.responses) {
        if (update.update.oneofKind === 'chanClose') {
          // closingTxid is bytes on the wire; render as hex for the assertion.
          return Buffer.from(update.update.chanClose.closingTxid).toString('hex');
        }
      }
      throw new Error('closeChannel stream ended without a chanClose update');
    })();
    // As the channel initiator, litd broadcasts the cooperative closing tx
    // over the same asynchronous relay path (litd → btcd → bitcoind); the
    // closing txid is only revealed via the stream once it confirms. The
    // funding and send txs are already mined, so the closing tx is the only
    // thing that can appear in the mempool — wait for it before mining.
    await waitForMempoolNonEmpty();
    await mineBlocks(6);
    const closingTxid = await closeDone;
    expect(closingTxid).toMatch(/^[0-9a-f]{64}$/);

    // The stream is abandoned after chanClose (no cancel API on the call);
    // litd is stopped and the transport dies in afterAll.
    await poll(
      async () => (await client!.listChannels(ListChannelsRequest.create({})).response).channels,
      (channels) => !channels.some((c) => c.remotePubkey.toLowerCase() === alice.identityPubkey.toLowerCase()),
      'channel to disappear after close',
      120_000,
    );
  });
});
