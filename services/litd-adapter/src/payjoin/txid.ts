/**
 * txid of a raw Bitcoin transaction: double-SHA256 of the serialization
 * without witness data, printed in reversed (display) byte order.
 */
import { createHash } from 'node:crypto';

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Uint8Array) {}

  get position(): number {
    return this.offset;
  }

  take(n: number): Uint8Array {
    if (this.offset + n > this.bytes.length) throw new Error('raw transaction is truncated');
    const out = this.bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  peek(n: number): Uint8Array {
    return this.bytes.subarray(this.offset, this.offset + n);
  }

  varInt(): number {
    const first = this.take(1)[0] ?? 0;
    if (first < 0xfd) return first;
    const width = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
    let value = 0;
    this.take(width).forEach((b, i) => {
      value += b * 2 ** (8 * i);
    });
    if (!Number.isSafeInteger(value)) throw new Error('raw transaction varint out of range');
    return value;
  }

  done(): boolean {
    return this.offset === this.bytes.length;
  }
}

const sha256 = (b: Uint8Array): Buffer => createHash('sha256').update(b).digest();

export function txidOfRawTx(raw: Uint8Array): string {
  const r = new Reader(raw);
  const version = r.take(4);
  const marker = r.peek(2);
  const segwit = marker[0] === 0x00 && marker[1] === 0x01;
  if (segwit) r.take(2);

  const bodyStart = r.position;
  const inputs = r.varInt();
  for (let i = 0; i < inputs; i++) {
    r.take(36);
    r.take(r.varInt());
    r.take(4);
  }
  const outputs = r.varInt();
  for (let i = 0; i < outputs; i++) {
    r.take(8);
    r.take(r.varInt());
  }
  const body = raw.subarray(bodyStart, r.position);

  if (segwit) {
    for (let i = 0; i < inputs; i++) {
      const items = r.varInt();
      for (let j = 0; j < items; j++) r.take(r.varInt());
    }
  }
  const locktime = r.take(4);
  if (!r.done()) throw new Error('raw transaction has trailing bytes');

  const stripped = Buffer.concat([version, body, locktime]);
  return sha256(sha256(stripped)).reverse().toString('hex');
}
