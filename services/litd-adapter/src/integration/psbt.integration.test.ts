import { beforeAll, describe, expect, it } from 'vitest';

import { AddressType } from '@sovereign/litd-proto';
import {
  ALICE,
  BOB,
  adminMacaroonPath,
  bitcoinSendTo,
  bootstrapHarness,
  makeLightningClient,
  mineBlocks,
  tlsCertPath,
} from '@sovereign/harness-regtest';

import { createPsbtOps, type PsbtOps } from '../index.js';
import { pollUntil } from './helpers.js';

// WalletKit PSBT surface against real LND (regtest): lnd-alice funds,
// finalizes and publishes a PSBT paying lnd-bob. This is the path payjoin
// sends take instead of SendCoins.

let ops: PsbtOps;

async function newAddress(node: typeof ALICE): Promise<string> {
  const client = await makeLightningClient(node);
  return (await client.newAddress({ type: AddressType.WITNESS_PUBKEY_HASH, account: '' })).response.address;
}

async function confirmedSat(node: typeof ALICE): Promise<bigint> {
  const client = await makeLightningClient(node);
  return (await client.walletBalance({ account: '', minConfs: 1 })).response.confirmedBalance;
}

async function unconfirmedSat(node: typeof ALICE): Promise<bigint> {
  const client = await makeLightningClient(node);
  return (await client.walletBalance({ account: '', minConfs: 1 })).response.unconfirmedBalance;
}

beforeAll(async () => {
  await bootstrapHarness();
  const start = await confirmedSat(ALICE);
  await bitcoinSendTo(await newAddress(ALICE), 1);
  await mineBlocks(6);
  await pollUntil(
    'lnd-alice to see its confirmed deposit',
    async () => {
      if ((await confirmedSat(ALICE)) <= start) throw new Error('deposit not confirmed yet');
    },
    60_000,
  );
  ops = await createPsbtOps({
    rpcHost: ALICE.rpcHost,
    rpcPort: ALICE.rpcPort,
    tlsCertPath: tlsCertPath(ALICE),
    macaroonPath: adminMacaroonPath(ALICE),
  });
}, 180_000);

describe('WalletKit PSBT send (lnd-alice -> lnd-bob)', () => {
  it('funds, finalizes and publishes; bob sees the payment and a republish is harmless', async () => {
    const bobBefore = await unconfirmedSat(BOB);
    const amount = 123_456n;
    const funded = await ops.fundPsbt({ outputs: { [await newAddress(BOB)]: amount }, satPerVbyte: 2n, minConfs: 1 });
    expect(funded.leases.length).toBeGreaterThan(0);

    const { rawTx } = await ops.finalizePsbt(funded.psbt);
    await ops.publishTransaction(rawTx, 'psbt-integration');
    await pollUntil(
      'lnd-bob to see the unconfirmed payment',
      async () => {
        if ((await unconfirmedSat(BOB)) - bobBefore !== amount) throw new Error('payment not seen yet');
      },
      30_000,
    );

    // Crash-after-publish recovery republishes; lnd must accept it again.
    await expect(ops.publishTransaction(rawTx, 'psbt-integration')).resolves.toBeUndefined();
  });

  it('releases the leases of an abandoned PSBT so the coins are spendable again', async () => {
    const funded = await ops.fundPsbt({ outputs: { [await newAddress(BOB)]: 10_000n }, satPerVbyte: 2n, minConfs: 1 });
    await ops.releaseLeases(funded.leases);
    // A second funding of the same full balance only succeeds if the first
    // attempt's inputs were unleased.
    const again = await ops.fundPsbt({ outputs: { [await newAddress(BOB)]: 10_000n }, satPerVbyte: 2n, minConfs: 1 });
    expect(again.leases.map((l) => `${l.txid}:${l.vout}`)).toEqual(funded.leases.map((l) => `${l.txid}:${l.vout}`));
    await ops.releaseLeases(again.leases);
  });
});
