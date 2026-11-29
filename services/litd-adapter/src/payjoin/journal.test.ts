import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { JsonFilePayjoinJournal, type PayjoinSendRecord } from './journal.js';

const record = (id: string, createdAt: number): PayjoinSendRecord => ({
  id,
  createdAt,
  deadline: createdAt + 60_000,
  bip21: 'bitcoin:bcrt1qdest?pj=x',
  address: 'bcrt1qdest',
  amountSat: '200000',
  satPerVbyte: 2,
  fundedPsbtHex: '70736274ff',
  originalPsbtHex: '70736274ff',
  fallbackTxHex: '00',
  fallbackTxid: 'aa'.repeat(32),
  leases: [{ lockIdHex: '07', txid: 'bb'.repeat(32), vout: 1 }],
  senderEvents: ['{"e":1}'],
  phase: { kind: 'awaiting-receiver' },
});
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('JsonFilePayjoinJournal', () => {
  it('round-trips records, one owner-only file per send, oldest first', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'pj-')), 'payjoin-sends');
    const journal = new JsonFilePayjoinJournal(dir);
    await journal.put(record(B, 2));
    await journal.put(record(A, 1));
    await journal.put({ ...record(A, 1), phase: { kind: 'sent', route: 'payjoin', txid: 'cc'.repeat(32) } });

    expect((await journal.list()).map((r) => [r.id, r.phase.kind])).toEqual([
      [A, 'sent'],
      [B, 'awaiting-receiver'],
    ]);
    expect(readdirSync(dir).sort()).toEqual([`${A}.json`, `${B}.json`]);
    expect(statSync(join(dir, `${A}.json`)).mode & 0o777).toBe(0o600);
  });

  it('reads an empty journal when nothing was ever sent', async () => {
    const journal = new JsonFilePayjoinJournal(join(mkdtempSync(join(tmpdir(), 'pj-')), 'missing'));
    expect(await journal.list()).toEqual([]);
    expect(await journal.get(A)).toBeUndefined();
  });

  it('surfaces a corrupt record instead of reading it as no send', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pj-'));
    writeFileSync(join(dir, `${A}.json`), '{ torn');
    await expect(new JsonFilePayjoinJournal(dir).list()).rejects.toThrow(SyntaxError);
  });

  it('refuses ids that could escape the journal directory', async () => {
    const journal = new JsonFilePayjoinJournal(mkdtempSync(join(tmpdir(), 'pj-')));
    await expect(journal.get('../../etc/passwd')).rejects.toThrow(/invalid payjoin send id/);
  });
});
