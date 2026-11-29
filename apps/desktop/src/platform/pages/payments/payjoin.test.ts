import { describe, expect, it } from 'vitest';
import type { PayjoinInspectView, PayjoinSendView } from '../../../modeb/bridge-client.js';
import { isPaymentRequest, payjoinStatus, sendRoute, timeLeft } from './payjoin.js';

const offered: PayjoinInspectView = { payjoin: true, address: 'bcrt1qexample', amountSat: '5000' };
const plain: PayjoinInspectView = { payjoin: false, address: 'bcrt1qexample', amountSat: null, reason: 'no BIP 77 payjoin endpoint in this URI (missing pj)' };

function send(phase: PayjoinSendView['phase']): PayjoinSendView {
  return { id: 'id', createdAt: 0, deadline: 300_000, address: 'bcrt1qexample', amountSat: '5000', fallbackTxid: 'f'.repeat(64), phase };
}

describe('isPaymentRequest', () => {
  it('matches bitcoin: in any case, and not a bare address', () => {
    expect(isPaymentRequest('BITCOIN:BCRT1QX?pj=x')).toBe(true);
    expect(isPaymentRequest('  bitcoin:bcrt1qx')).toBe(true);
    expect(isPaymentRequest('bcrt1qx')).toBe(false);
  });
});

describe('sendRoute', () => {
  it('uses payjoin only when the request offers it and a relay is set', () => {
    expect(sendRoute(offered, 'https://relay.example')).toBe('payjoin');
  });

  it('asks for a relay when payjoin is offered but off', () => {
    expect(sendRoute(offered, null)).toBe('needs-relay');
  });

  it('sends normally without a payjoin offer, or while the setting is unknown', () => {
    expect(sendRoute(plain, 'https://relay.example')).toBe('plain');
    expect(sendRoute(undefined, 'https://relay.example')).toBe('plain');
    expect(sendRoute(offered, undefined)).toBe('plain');
  });
});

describe('payjoinStatus', () => {
  it('waits for the receiver with the time left until the deadline', () => {
    const s = payjoinStatus(send({ kind: 'awaiting-receiver' }), 300_000 - 65_000);
    expect(s.state).toBe('waiting');
    expect(s.body).toContain('1:05');
    expect(timeLeft(300_000, 400_000)).toBe('0:00');
  });

  it('claims payjoin only for the payjoin route', () => {
    const pj = payjoinStatus(send({ kind: 'sent', route: 'payjoin', txid: 'a'.repeat(64) }));
    expect(pj).toMatchObject({ state: 'sent', title: 'Sent as a payjoin', txid: 'a'.repeat(64) });
    const fb = payjoinStatus(send({ kind: 'sent', route: 'fallback', txid: 'f'.repeat(64), reason: 'the receiver did not answer before the timeout' }));
    expect(fb).toMatchObject({ state: 'sent', title: 'Sent as an ordinary transaction', txid: 'f'.repeat(64) });
    expect(fb.body).toBe('Payjoin did not happen: the receiver did not answer before the timeout');
    expect(payjoinStatus(send({ kind: 'publishing', route: 'fallback' })).title).toBe('Broadcasting the ordinary transaction');
  });

  it("passes lnd's recovery message through verbatim", () => {
    const s = payjoinStatus(send({ kind: 'needs-recovery', message: 'insufficient fee: 141 < 282' }));
    expect(s).toMatchObject({ state: 'refused', message: 'insufficient fee: 141 < 282' });
    expect(s.txid).toBeUndefined();
  });
});
