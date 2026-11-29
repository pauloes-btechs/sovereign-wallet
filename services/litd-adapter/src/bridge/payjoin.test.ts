import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { segwitAddressEncode } from '@sovereign/wallet-core';
import { describe, expect, it } from 'vitest';

import type { PsbtOps } from '../psbt.js';

import { BridgePayjoin, parseRelayUrl, routePayjoin } from './payjoin.js';
import { NO_ROUTE } from './subserver-routes.js';
import { BridgeRequestError } from './session.js';

// Real BIP 77 URIs, built with the payjoin SDK's ReceiverBuilder (directory
// https://directory.example, OHTTP keys from a regtest payjoin-mailroom).
const PJ = 'pjos=0&pj=HTTPS://DIRECTORY.EXAMPLE/3L5ZWDRKEWHGZ%23EX1R06SC6C-OH1QYPFTVUPC5KYLCXFZ9JE2MQR4RC27WDAC8Y5K0K0D985RAD34DJRMYC-RK1QGVHXWTYVG4SPZYDRYW0G23S6JLZ7YLJGLAD3PCPWW8U8DQFFPETJ';
const ADDRESS = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const WITH_AMOUNT = `bitcoin:${ADDRESS}?amount=0.002&${PJ}`;
const NO_AMOUNT = `bitcoin:${ADDRESS}?${PJ}`;
const PLAIN = `bitcoin:${ADDRESS}?amount=0.002`;
const P2MR = segwitAddressEncode('bcrt', 2, Array.from({ length: 32 }, () => 7));

function recordingPsbt(): PsbtOps & { readonly funded: Record<string, bigint>[] } {
  const funded: Record<string, bigint>[] = [];
  return {
    funded,
    fundPsbt: async ({ outputs }) => {
      funded.push({ ...outputs });
      // Stop before signing: these tests cover routing and guards only.
      throw new Error('stop after funding');
    },
    finalizePsbt: async () => {
      throw new Error('unused');
    },
    publishTransaction: async () => undefined,
    releaseLeases: async () => undefined,
  };
}

async function fresh(relay?: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'bridge-pj-'));
  const psbt = recordingPsbt();
  const payjoin = new BridgePayjoin({ dataDir, psbt: async () => psbt });
  await payjoin.load();
  if (relay !== undefined) await payjoin.setRelay(relay);
  const call = (method: string, path: string, body: Record<string, unknown> = {}) => routePayjoin(payjoin, method, path, async () => body);
  return { dataDir, psbt, payjoin, call };
}

async function status(work: Promise<unknown>): Promise<number> {
  const err = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof BridgeRequestError)) throw new Error(`expected a BridgeRequestError, got ${String(err)}`);
  return err.httpStatus;
}

describe('parseRelayUrl', () => {
  it('accepts https relays and a plain-http relay on this machine', () => {
    expect(parseRelayUrl('https://relay.example/')).toBe('https://relay.example');
    expect(parseRelayUrl(' http://127.0.0.1:8091 ')).toBe('http://127.0.0.1:8091');
  });

  it.each(['http://relay.example', 'ftp://relay.example', 'https://user:pw@relay.example', 'https://relay.example/?x=1', 'https://relay.example/sub', 'not a url'])(
    'refuses %s',
    (url) => {
      expect(() => parseRelayUrl(url)).toThrow(BridgeRequestError);
    },
  );
});

describe('payjoin relay setting', () => {
  it('is off until a relay is set, and persists the relay owner-only', async () => {
    const { call, dataDir } = await fresh();
    expect(await call('GET', '/payjoin/config')).toMatchObject({ relayUrl: null });

    expect(await call('PUT', '/payjoin/config', { relayUrl: 'https://relay.example' })).toMatchObject({ relayUrl: 'https://relay.example' });
    const file = join(dataDir, 'payjoin', 'config.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ relayUrl: 'https://relay.example' });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const reloaded = new BridgePayjoin({ dataDir, psbt: async () => recordingPsbt() });
    await reloaded.load();
    expect(reloaded.config().relayUrl).toBe('https://relay.example');

    expect(await call('PUT', '/payjoin/config', { relayUrl: null })).toMatchObject({ relayUrl: null });
  });

  it('refuses a non-https remote relay', async () => {
    const { call } = await fresh();
    expect(await status(call('PUT', '/payjoin/config', { relayUrl: 'http://relay.example' }))).toBe(400);
  });
});

describe('payjoin routes', () => {
  it('says whether a payment request can be paid with payjoin', async () => {
    const { call } = await fresh();
    expect(await call('POST', '/onchain/payjoin/inspect', { bip21: WITH_AMOUNT })).toEqual({ payjoin: true, address: ADDRESS, amountSat: '200000' });
    expect(await call('POST', '/onchain/payjoin/inspect', { bip21: PLAIN })).toMatchObject({ payjoin: false, address: ADDRESS, amountSat: '200000' });
    expect(await status(call('POST', '/onchain/payjoin/inspect', { bip21: 'nonsense' }))).toBe(400);
  });

  it('refuses to send while payjoin is off', async () => {
    const { call, psbt } = await fresh();
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: WITH_AMOUNT, satPerVbyte: 2 }))).toBe(409);
    expect(psbt.funded).toEqual([]);
  });

  it('refuses a payjoin to an unactivated SegWit version (BIP-360 P2MR) before funding', async () => {
    const { call, psbt } = await fresh('https://relay.example');
    const bip21 = `bitcoin:${P2MR}?amount=0.002&${PJ}`;
    // The payjoin SDK itself accepts this URI; the wallet's send guard must not.
    expect(await call('POST', '/onchain/payjoin/inspect', { bip21 })).toMatchObject({ payjoin: true, address: P2MR });
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21, satPerVbyte: 2 }))).toBe(400);
    expect(psbt.funded).toEqual([]);
  });

  it('refuses a request without a payjoin endpoint, and an amount that contradicts the request', async () => {
    const { call, psbt } = await fresh('https://relay.example');
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: PLAIN, satPerVbyte: 2 }))).toBe(400);
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: WITH_AMOUNT, amountSat: '199999', satPerVbyte: 2 }))).toBe(400);
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: NO_AMOUNT, satPerVbyte: 2 }))).toBe(400);
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: WITH_AMOUNT, satPerVbyte: 0 }))).toBe(400);
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: WITH_AMOUNT, satPerVbyte: 1.5 }))).toBe(400);
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: WITH_AMOUNT, satPerVbyte: 2, requestId: 'nope' }))).toBe(400);
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: WITH_AMOUNT, satPerVbyte: 2, timeoutSec: 5 }))).toBe(400);
    expect(psbt.funded).toEqual([]);
  });

  it('funds exactly the requested payment, and says nothing was sent when funding fails', async () => {
    const { call, psbt } = await fresh('https://relay.example');
    // 422: the send never existed, so the app can safely say "not sent".
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: NO_AMOUNT, amountSat: '150000', satPerVbyte: 2 }))).toBe(422);
    expect(await status(call('POST', '/onchain/payjoin/send', { bip21: WITH_AMOUNT, satPerVbyte: 2 }))).toBe(422);
    expect(psbt.funded).toEqual([{ [ADDRESS]: 150_000n }, { [ADDRESS]: 200_000n }]);
  });

  it('lists sends and 404s an unknown one', async () => {
    const { call } = await fresh();
    expect(await call('GET', '/onchain/payjoin/sends')).toEqual({ sends: [] });
    expect(await status(call('GET', '/onchain/payjoin/sends/11111111-1111-4111-8111-111111111111'))).toBe(404);
    expect(await call('GET', '/onchain/other')).toBe(NO_ROUTE);
  });
});
