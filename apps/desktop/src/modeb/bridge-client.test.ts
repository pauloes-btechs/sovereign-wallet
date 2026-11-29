import { describe, expect, it } from 'vitest';
import { BridgeClient, BridgeHttpError, sendMayHaveHappened } from './bridge-client.js';

describe('sendMayHaveHappened', () => {
  it('treats a lost response or a server-side failure as possibly sent', () => {
    expect(sendMayHaveHappened(new BridgeHttpError(0, 'fetch failed'))).toBe(true);
    expect(sendMayHaveHappened(new BridgeHttpError(502, 'deadline exceeded'))).toBe(true);
    expect(sendMayHaveHappened(new Error('anything else'))).toBe(true);
  });

  it('treats a 4xx rejection as nothing sent', () => {
    expect(sendMayHaveHappened(new BridgeHttpError(400, 'fee must be at least 1'))).toBe(false);
    expect(sendMayHaveHappened(new BridgeHttpError(409, 'wallet locked'))).toBe(false);
  });
});

/** A client over a fake bridge that records each request and answers `reply`. */
function recording(reply: { status: number; body: unknown } = { status: 200, body: {} }) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const client = new BridgeClient({
    bridgeUrl: 'http://127.0.0.1:1',
    bridgeToken: 't',
    fetchImpl: async (input, init) => {
      calls.push({
        method: init?.method ?? 'GET',
        path: String(input).replace('http://127.0.0.1:1', ''),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    },
  });
  return { client, calls };
}

describe('payjoin routes', () => {
  it('reads and sets the relay, with null turning payjoin off', async () => {
    const { client, calls } = recording();
    await client.payjoinConfig();
    await client.setPayjoinRelay('https://relay.example');
    await client.setPayjoinRelay(null);
    expect(calls).toEqual([
      { method: 'GET', path: '/payjoin/config', body: undefined },
      { method: 'PUT', path: '/payjoin/config', body: { relayUrl: 'https://relay.example' } },
      { method: 'PUT', path: '/payjoin/config', body: { relayUrl: null } },
    ]);
  });

  it('inspects, sends and reads sends on their routes', async () => {
    const { client, calls } = recording();
    await client.inspectPayjoin('bitcoin:bcrt1qx?pj=x');
    await client.sendPayjoin({ requestId: '44444444-4444-4444-8444-444444444444', bip21: 'bitcoin:bcrt1qx?amount=0.001&pj=x', satPerVbyte: 2 });
    await client.sendPayjoin({ requestId: '44444444-4444-4444-8444-444444444444', bip21: 'bitcoin:bcrt1qx?pj=x', amountSat: '5000', satPerVbyte: 2, timeoutSec: 60 });
    await client.payjoinSends();
    await client.payjoinSend('0b0c6a8e-2f5d-4c55-9d0e-0a6c1f1e9a11');
    expect(calls).toEqual([
      { method: 'POST', path: '/onchain/payjoin/inspect', body: { bip21: 'bitcoin:bcrt1qx?pj=x' } },
      { method: 'POST', path: '/onchain/payjoin/send', body: { requestId: '44444444-4444-4444-8444-444444444444', bip21: 'bitcoin:bcrt1qx?amount=0.001&pj=x', satPerVbyte: 2 } },
      { method: 'POST', path: '/onchain/payjoin/send', body: { requestId: '44444444-4444-4444-8444-444444444444', bip21: 'bitcoin:bcrt1qx?pj=x', amountSat: '5000', satPerVbyte: 2, timeoutSec: 60 } },
      { method: 'GET', path: '/onchain/payjoin/sends', body: undefined },
      { method: 'GET', path: '/onchain/payjoin/sends/0b0c6a8e-2f5d-4c55-9d0e-0a6c1f1e9a11', body: undefined },
    ]);
  });

  it("surfaces the bridge's refusal message and status", async () => {
    const { client } = recording({ status: 409, body: { error: 'payjoin is off: set an OHTTP relay first' } });
    const err = await client.sendPayjoin({ requestId: '44444444-4444-4444-8444-444444444444', bip21: 'bitcoin:bcrt1qx?pj=x', satPerVbyte: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeHttpError);
    expect(err).toMatchObject({ status: 409, message: 'payjoin is off: set an OHTTP relay first' });
    expect(sendMayHaveHappened(err)).toBe(false);
  });
});
