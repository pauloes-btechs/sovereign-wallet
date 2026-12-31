/**
 * In-process Esplora stub for the real-daemon waved tests (test-only;
 * excluded from the build).
 *
 * It answers the Esplora REST routes waved polls with the SAME shapes a real
 * Esplora returns, for an empty wallet on a short self-consistent regtest
 * chain:
 * - `/blocks/tip/height`, `/blocks/tip/hash`, `/block-height/<h>` → text;
 * - `/block/<id>` → JSON, `/block/<id>/header` → 80-byte header as hex,
 *   `/block/<id>/raw` → serialized block bytes; every header hashes to its
 *   id, links to its parent and commits to its coinbase;
 * - `/scripthash/<h>` and `/address/<a>` (stats) → an OBJECT with zeroed
 *   `chain_stats` / `mempool_stats`; their list routes (`…/txs…`, `…/utxo`)
 *   → `[]`.
 * waved v0.2.x tolerated looser answers; v0.3.0 parses script stats as an
 * object and hashes the headers it fetches (upstream watch, issue #85), so a
 * stub that returns `[]` everywhere fails wallet creation there.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import { freePort } from './ports.js';

function sha256d(buf: Buffer): Buffer {
  return createHash('sha256').update(createHash('sha256').update(buf).digest()).digest();
}

/** Minimal BIP34 coinbase for `height`: one input, one zero-value OP_TRUE output. */
function coinbaseTx(height: number): Buffer {
  const h = Buffer.alloc(4);
  h.writeUInt32LE(height, 0);
  const heightPush = Buffer.concat([Buffer.from([3]), h.subarray(0, 3)]);
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0, 0);
    return b;
  };
  return Buffer.concat([
    u32(1), // version
    Buffer.from([1]), // 1 input
    Buffer.alloc(32), // null prevout hash
    u32(0xffffffff), // prevout index
    Buffer.from([heightPush.length]),
    heightPush,
    u32(0xffffffff), // sequence
    Buffer.from([1]), // 1 output
    Buffer.alloc(8), // value 0
    Buffer.from([1, 0x51]), // script OP_TRUE
    u32(0), // locktime
  ]);
}

export interface StubBlock {
  height: number;
  time: number;
  bits: number;
  nonce: number;
  /** Block id: double-SHA256 of the header, byte-reversed hex. */
  hash: string;
  previousHash: string;
  merkleRoot: string;
  /** Raw 80-byte header, hex — what Esplora's /block/<hash>/header returns. */
  headerHex: string;
  /** Serialized block (header + coinbase) — Esplora's /block/<hash>/raw. */
  raw: Buffer;
}

/**
 * A self-consistent regtest chain: each header hashes to its id, links to
 * its parent, commits to its coinbase, and meets the regtest target
 * (0x207fffff), so a client that validates headers and blocks accepts it.
 * Heights below `base` are not served.
 */
export class StubChain {
  private readonly blocks = new Map<number, StubBlock>();
  private readonly byHash = new Map<string, StubBlock>();

  constructor(
    readonly base: number,
    readonly tip: number,
    private readonly baseTime = 1700000000,
  ) {}

  at(height: number): StubBlock | undefined {
    if (height < this.base || height > this.tip) return undefined;
    for (let h = this.base; h <= height; h++) {
      if (!this.blocks.has(h)) this.mine(h);
    }
    return this.blocks.get(height);
  }

  byId(hash: string): StubBlock | undefined {
    this.at(this.tip);
    return this.byHash.get(hash);
  }

  private mine(height: number): void {
    const prev = this.blocks.get(height - 1);
    const prevInternal = prev === undefined ? Buffer.alloc(32) : Buffer.from(prev.hash, 'hex').reverse();
    const coinbase = coinbaseTx(height);
    const merkle = sha256d(coinbase); // one tx: merkle root = its txid
    const time = this.baseTime + (height - this.base) * 600;
    const bits = 0x207fffff;
    for (let nonce = 0; ; nonce++) {
      const header = Buffer.alloc(80);
      header.writeUInt32LE(0x20000000, 0);
      prevInternal.copy(header, 4);
      merkle.copy(header, 36);
      header.writeUInt32LE(time, 68);
      header.writeUInt32LE(bits, 72);
      header.writeUInt32LE(nonce, 76);
      const hash = Buffer.from(sha256d(header)).reverse();
      // regtest target 0x7fffff·256^29: the big-endian hash must be below it.
      if (hash[0]! >= 0x7f) continue;
      const block: StubBlock = {
        height,
        time,
        bits,
        nonce,
        hash: hash.toString('hex'),
        previousHash: Buffer.from(prevInternal).reverse().toString('hex'),
        merkleRoot: Buffer.from(merkle).reverse().toString('hex'),
        headerHex: header.toString('hex'),
        raw: Buffer.concat([header, Buffer.from([1]), coinbase]),
      };
      this.blocks.set(height, block);
      this.byHash.set(block.hash, block);
      return;
    }
  }
}

/** `/scripthash/<hash>` or `/address/<addr>` (no further segment) → the
 * hash/address; any other route → undefined. */
export function esploraStatsSubject(url: string): { kind: 'scripthash' | 'address'; id: string } | undefined {
  const m = /^\/(scripthash|address)\/([^/]+)\/?$/.exec(url);
  if (m === null) return undefined;
  const [, kind, id] = m;
  if ((kind !== 'scripthash' && kind !== 'address') || id === undefined) return undefined;
  return { kind, id };
}

interface EsploraTxoStats {
  funded_txo_count: number;
  funded_txo_sum: number;
  spent_txo_count: number;
  spent_txo_sum: number;
  tx_count: number;
}

/** Esplora's stats object for a script/address with no history. */
export function emptyEsploraStats(subject: { kind: 'scripthash' | 'address'; id: string }): Record<string, string | EsploraTxoStats> {
  const zero = (): EsploraTxoStats => ({
    funded_txo_count: 0,
    funded_txo_sum: 0,
    spent_txo_count: 0,
    spent_txo_sum: 0,
    tx_count: 0,
  });
  return { [subject.kind]: subject.id, chain_stats: zero(), mempool_stats: zero() };
}

/**
 * Esplora over HTTP on a free loopback port. Records every request path in
 * `requests` so tests can assert waved talked to the configured endpoint.
 */
export class EsploraStub {
  private server: http.Server | undefined;
  readonly requests: string[] = [];
  readonly chain = new StubChain(804000, 805000);

  async start(): Promise<number> {
    const port = await freePort();
    this.server = http.createServer((req, res) => {
      const url = (req.url ?? '').split('?')[0] ?? '';
      this.requests.push(url);
      const text = (body: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      const chain = this.chain;
      const notFound = (): void => {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Block not found');
      };
      if (url.endsWith('/blocks/tip/height')) return text(String(chain.tip));
      if (url.endsWith('/blocks/tip/hash')) return text(chain.at(chain.tip)!.hash);
      const byHeight = /^\/block-height\/(\d+)$/.exec(url);
      if (byHeight !== null) {
        const b = chain.at(Number(byHeight[1]));
        return b === undefined ? notFound() : text(b.hash);
      }
      const byId = /^\/block\/([0-9a-f]{64})(\/header|\/raw|\/status)?$/.exec(url);
      if (byId !== null) {
        const b = chain.byId(byId[1]!);
        if (b === undefined) return notFound();
        // Esplora serves the raw header as hex and the raw block as bytes;
        // waved v0.3.0 hashes them and rejects one that is not the block id.
        if (byId[2] === '/header') return text(b.headerHex);
        if (byId[2] === '/raw') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(b.raw);
          return;
        }
        if (byId[2] === '/status') {
          return text({ in_best_chain: true, height: b.height, next_best: chain.at(b.height + 1)?.hash ?? null });
        }
        return text({
          id: b.hash,
          height: b.height,
          version: 0x20000000,
          timestamp: b.time,
          mediantime: b.time,
          bits: b.bits,
          nonce: b.nonce,
          merkle_root: b.merkleRoot,
          previousblockhash: b.previousHash,
          tx_count: 1,
          size: b.raw.length,
          weight: b.raw.length * 4,
        });
      }
      // Real Esplora answers the stats route (`/scripthash/<hash>`,
      // `/address/<addr>`) with an OBJECT and the list routes (`…/txs…`,
      // `…/utxo`) with arrays. waved v0.3.0 probes the stats route while it
      // stamps the wallet's start block and rejects an array there.
      const stats = esploraStatsSubject(url);
      if (stats !== undefined) return text(emptyEsploraStats(stats));
      return text('[]');
    });
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    return port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
}

