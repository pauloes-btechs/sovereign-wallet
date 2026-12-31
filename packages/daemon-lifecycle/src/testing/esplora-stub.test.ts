/**
 * The Esplora stub must answer with the shapes a real Esplora returns: waved
 * v0.3.0 rejects a stats array and headers that do not hash to their id
 * (upstream watch, issue #85). These checks run without the waved binary.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EsploraStub, StubChain, emptyEsploraStats, esploraStatsSubject } from './esplora-stub.js';

function blockId(header: Buffer): string {
  const once = createHash('sha256').update(header).digest();
  return Buffer.from(createHash('sha256').update(once).digest()).reverse().toString('hex');
}

describe('StubChain', () => {
  const chain = new StubChain(100, 110);

  it('serves headers that hash to their id, link to their parent and meet the regtest target', () => {
    for (let h = 100; h <= 110; h++) {
      const b = chain.at(h);
      if (b === undefined) throw new Error(`no block at ${h}`);
      const header = Buffer.from(b.headerHex, 'hex');
      expect(header).toHaveLength(80);
      expect(blockId(header)).toBe(b.hash);
      expect(b.raw.subarray(0, 80).toString('hex')).toBe(b.headerHex);
      expect(parseInt(b.hash.slice(0, 2), 16)).toBeLessThan(0x7f);
      if (h > 100) expect(b.previousHash).toBe(chain.at(h - 1)?.hash);
    }
  });

  it('commits each header to its coinbase', () => {
    const b = chain.at(105);
    if (b === undefined) throw new Error('no block at 105');
    const coinbase = b.raw.subarray(81); // header + 1-byte tx count
    expect(blockId(coinbase)).toBe(b.merkleRoot);
    expect(Buffer.from(b.headerHex, 'hex').subarray(36, 68).reverse().toString('hex')).toBe(b.merkleRoot);
  });

  it('serves nothing outside [base, tip] and finds blocks by id', () => {
    expect(chain.at(99)).toBeUndefined();
    expect(chain.at(111)).toBeUndefined();
    const tip = chain.at(110);
    expect(tip && chain.byId(tip.hash)).toBe(tip);
  });
});

describe('Esplora stats routes', () => {
  it('matches only the stats route, not the list routes', () => {
    expect(esploraStatsSubject('/scripthash/ab12')).toEqual({ kind: 'scripthash', id: 'ab12' });
    expect(esploraStatsSubject('/address/bcrt1qxyz')).toEqual({ kind: 'address', id: 'bcrt1qxyz' });
    expect(esploraStatsSubject('/scripthash/ab12/txs')).toBeUndefined();
    expect(esploraStatsSubject('/scripthash/ab12/utxo')).toBeUndefined();
    expect(esploraStatsSubject('/blocks/tip/height')).toBeUndefined();
  });

  it('answers with an object carrying zeroed chain and mempool stats', () => {
    const zero = { funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 0 };
    expect(emptyEsploraStats({ kind: 'scripthash', id: 'ab12' })).toEqual({
      scripthash: 'ab12',
      chain_stats: zero,
      mempool_stats: zero,
    });
  });
});

describe('EsploraStub over HTTP', () => {
  const stub = new EsploraStub();
  let base = '';
  beforeAll(async () => {
    base = `http://127.0.0.1:${await stub.start()}`;
  });
  afterAll(async () => {
    await stub.stop();
  });

  it('serves stats as an object and lists as arrays', async () => {
    const stats: unknown = await (await fetch(`${base}/scripthash/ab12`)).json();
    expect(Array.isArray(stats)).toBe(false);
    expect(stats).toHaveProperty('chain_stats.funded_txo_count', 0);
    const txs: unknown = await (await fetch(`${base}/scripthash/ab12/txs`)).json();
    expect(txs).toEqual([]);
  });

  it('walks tip height → hash → header → raw consistently', async () => {
    const height = Number(await (await fetch(`${base}/blocks/tip/height`)).text());
    expect(height).toBe(stub.chain.tip);
    const hash = await (await fetch(`${base}/block-height/${height}`)).text();
    const headerHex = await (await fetch(`${base}/block/${hash}/header`)).text();
    expect(blockId(Buffer.from(headerHex, 'hex'))).toBe(hash);
    const raw = Buffer.from(await (await fetch(`${base}/block/${hash}/raw`)).arrayBuffer());
    expect(raw.subarray(0, 80).toString('hex')).toBe(headerHex);
    expect((await fetch(`${base}/block-height/${height + 1}`)).status).toBe(404);
  });
});
