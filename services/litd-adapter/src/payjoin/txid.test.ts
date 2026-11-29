import { describe, expect, it } from 'vitest';

import { txidOfRawTx } from './txid.js';

// Vectors taken from a regtest LND (listchaintxns: tx_hash + raw_tx_hex).
const SEGWIT = {
  txid: 'bdf62fd11f391249d35fd2294df3beed5043cfccd4de4fbf8448d671a8196f38',
  hex: '02000000000101673c78ce88851109a92413184403bfeaa58b9b8f0bced7200f3570ac335c3b770000000000ffffffff0240e20100000000001600145755cff1a73fe2f5890059a947340988d3949c9ea60e042a010000001600144ae3e0e4ed4e70fb6d9b72581702bff6de00e53a02483045022100d3683924ad50b7a8f26cec781c449b86374c40e50161a5e1dd78dbe1d54c13a5022067f33e78d76970f76b7e1ed25035566ab0c3a0a156b0be6510b0892aee6e419f0121032e811f7767a8aa08972b78d8b265d6bed3416bd10dc45ddafa15ef834b5f899300000000',
};
const LEGACY_COINBASE = {
  txid: 'ef6f090d9f92285fc605849d9b94e37d1b7d87c0b4a7d50862b48c65dc272404',
  hex: '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff1802800008fc4f210d15afd10e0b2f503253482f627463642fffffffff0100f2052a01000000160014fd43c5eb7322d7bd9f43c280860d5e89aae4fbbc00000000',
};

describe('txidOfRawTx', () => {
  it('matches lnd for a segwit spend (witness excluded)', () => {
    expect(txidOfRawTx(Buffer.from(SEGWIT.hex, 'hex'))).toBe(SEGWIT.txid);
  });

  it('matches lnd for a non-witness transaction', () => {
    expect(txidOfRawTx(Buffer.from(LEGACY_COINBASE.hex, 'hex'))).toBe(LEGACY_COINBASE.txid);
  });

  it('rejects truncated and padded input', () => {
    const raw = Buffer.from(SEGWIT.hex, 'hex');
    expect(() => txidOfRawTx(raw.subarray(0, raw.length - 1))).toThrow(/truncated/);
    expect(() => txidOfRawTx(Buffer.concat([raw, Buffer.from([0])]))).toThrow(/trailing/);
  });
});
