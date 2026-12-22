import { describe, expect, it } from 'vitest';

import { Invoice_InvoiceState } from '@sovereign/litd-proto';

import { mapInvoice } from './subservers.js';

function invoice(state: Invoice_InvoiceState): Parameters<typeof mapInvoice>[0] {
  return {
    rHash: new Uint8Array([0xab]),
    memo: 'm',
    value: 1_000n,
    amtPaidSat: 1_000n,
    state,
    creationDate: 1_700_000_000n,
    settleDate: 1_700_000_100n,
    expiry: 3_600n,
    paymentRequest: 'lnbcrt1',
    isKeysend: false,
  };
}

describe('mapInvoice states', () => {
  it('maps every lnd InvoiceState, including LND 0.22 PENDING_SETTLE', () => {
    expect(mapInvoice(invoice(Invoice_InvoiceState.OPEN)).state).toBe('open');
    expect(mapInvoice(invoice(Invoice_InvoiceState.SETTLED)).state).toBe('settled');
    expect(mapInvoice(invoice(Invoice_InvoiceState.CANCELED)).state).toBe('canceled');
    expect(mapInvoice(invoice(Invoice_InvoiceState.ACCEPTED)).state).toBe('accepted');
    expect(mapInvoice(invoice(Invoice_InvoiceState.PENDING_SETTLE)).state).toBe('accepted');
  });

  it('gives a settle time only to SETTLED, not to PENDING_SETTLE', () => {
    expect(mapInvoice(invoice(Invoice_InvoiceState.SETTLED)).settledAt).toBe(1_700_000_100_000);
    expect(mapInvoice(invoice(Invoice_InvoiceState.PENDING_SETTLE)).settledAt).toBeNull();
  });
});
