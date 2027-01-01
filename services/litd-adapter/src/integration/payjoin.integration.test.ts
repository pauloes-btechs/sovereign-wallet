import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { AddressType, walletKitClient } from '@sovereign/litd-proto';
import {
  ALICE,
  BOB,
  adminMacaroonPath,
  bitcoinSendTo,
  bootstrapHarness,
  makeLightningClient,
  makeTransport,
  mineBlocks,
  tlsCertPath,
} from '@sovereign/harness-regtest';

import { BridgePayjoin } from '../bridge/payjoin.js';
import { createPsbtOps } from '../index.js';
import { pollUntil } from './helpers.js';
import { startTestReceiver } from './payjoin-receiver.js';

// BIP 77 payjoin send, real everything: lnd-alice pays lnd-bob through the
// bridge's payjoin service, a payjoin-mailroom directory and a second one as
// the OHTTP relay (harness/regtest/scripts/payjoin-mailroom.sh), and bob
// answers with the SDK receiver driving his own LND.
const DIRECTORY = process.env['SOVEREIGN_PAYJOIN_DIRECTORY'] ?? 'http://127.0.0.1:18090';
const RELAY = process.env['SOVEREIGN_PAYJOIN_RELAY'] ?? 'http://127.0.0.1:18091';

type Node = typeof ALICE;

async function newAddress(node: Node): Promise<string> {
  const client = await makeLightningClient(node);
  return (await client.newAddress({ type: AddressType.WITNESS_PUBKEY_HASH, account: '' })).response.address;
}

async function confirmedSat(node: Node): Promise<bigint> {
  const client = await makeLightningClient(node);
  return (await client.walletBalance({ account: '', minConfs: 1 })).response.confirmedBalance;
}

async function fund(node: Node, btc: number): Promise<void> {
  const before = await confirmedSat(node);
  await bitcoinSendTo(await newAddress(node), btc);
  await mineBlocks(6);
  await pollUntil(
    `${node.name} to see its confirmed deposit`,
    async () => {
      if ((await confirmedSat(node)) <= before) throw new Error('deposit not confirmed yet');
    },
    60_000,
  );
}

async function txInputs(node: Node, txid: string): Promise<number> {
  const client = await makeLightningClient(node);
  return pollUntil(
    `${node.name} to see ${txid}`,
    async () => {
      const { transactions } = (await client.getTransactions({ startHeight: 0, endHeight: -1, account: '', indexOffset: 0, maxTransactions: 0, reverse: false })).response;
      const tx = transactions.find((t) => t.txHash === txid);
      if (tx === undefined) throw new Error('not seen yet');
      return tx.previousOutpoints.length;
    },
    30_000,
  );
}

let payjoin: BridgePayjoin;
let bobWalletKit: walletKitClient.WalletKitClient;

beforeAll(async () => {
  await bootstrapHarness();
  await fund(ALICE, 2);
  await fund(BOB, 1);
  const alicePsbt = await createPsbtOps({
    rpcHost: ALICE.rpcHost,
    rpcPort: ALICE.rpcPort,
    tlsCertPath: tlsCertPath(ALICE),
    macaroonPath: adminMacaroonPath(ALICE),
  });
  payjoin = new BridgePayjoin({ dataDir: mkdtempSync(join(tmpdir(), 'payjoin-it-')), psbt: async () => alicePsbt });
  await payjoin.load();
  await payjoin.setRelay(RELAY);
  bobWalletKit = new walletKitClient.WalletKitClient(await makeTransport(BOB));
}, 240_000);

describe('payjoin send (lnd-alice -> lnd-bob, BIP 77)', () => {
  it('broadcasts a payjoin with an input from each side', async () => {
    const receiver = await startTestReceiver({
      walletKit: bobWalletKit,
      address: await newAddress(BOB),
      amountSat: 200_000n,
      directoryUrl: DIRECTORY,
      relayUrl: RELAY,
    });
    expect(await payjoin.inspect(receiver.bip21)).toMatchObject({ payjoin: true, amountSat: '200000' });

    const started = await payjoin.send({ bip21: receiver.bip21, amountSat: undefined, satPerVbyte: 2, timeoutSec: 120 });
    await receiver.answer();
    await payjoin.sends.settled();

    const done = await payjoin.sends.get(started.id);
    expect(done?.phase).toMatchObject({ kind: 'sent', route: 'payjoin' });
    if (done?.phase.kind !== 'sent') throw new Error('unreachable');
    expect(done.phase.txid).not.toBe(started.fallbackTxid);
    expect(await txInputs(BOB, done.phase.txid)).toBeGreaterThanOrEqual(2);
  });

  it('pays with the original transaction when the receiver never answers', async () => {
    const receiver = await startTestReceiver({
      walletKit: bobWalletKit,
      address: await newAddress(BOB),
      amountSat: 50_000n,
      directoryUrl: DIRECTORY,
      relayUrl: RELAY,
    });
    const started = await payjoin.send({ bip21: receiver.bip21, amountSat: undefined, satPerVbyte: 2, timeoutSec: 30 });
    await payjoin.sends.settled();

    const done = await payjoin.sends.get(started.id);
    expect(done?.phase).toEqual({
      kind: 'sent',
      route: 'fallback',
      txid: started.fallbackTxid,
      reason: 'the receiver did not answer before the deadline',
    });
    expect(await txInputs(BOB, started.fallbackTxid)).toBeGreaterThanOrEqual(1);
  }, 120_000);
});
