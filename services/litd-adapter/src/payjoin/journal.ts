/**
 * Durable record of each payjoin send, written before anything leaves the
 * process (persist-before-dispatch). A send that is interrupted by a crash
 * resumes from its record: it never refunds, never re-selects coins, and
 * only ever broadcasts one of the two transactions it already holds. Those
 * two (the payjoin and the fallback) spend the same inputs, so at most one
 * can confirm.
 *
 * One file per send (`<dir>/<id>.json`, mode 0600, tmp + rename) so
 * concurrent sends never write the same file.
 */
import { mkdir, open, readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

export type PayjoinRoute = 'payjoin' | 'fallback';

export type PayjoinSendPhase =
  /** Original PSBT is (being) offered to the receiver; polling for a proposal. */
  | { readonly kind: 'awaiting-receiver' }
  /** This exact transaction is being broadcast. Recovery republishes it. */
  | { readonly kind: 'publishing'; readonly route: PayjoinRoute; readonly txHex: string; readonly reason?: string }
  | { readonly kind: 'sent'; readonly route: PayjoinRoute; readonly txid: string; readonly reason?: string }
  /** lnd refused every broadcast this send holds; the message is lnd's. */
  | { readonly kind: 'needs-recovery'; readonly message: string };

export interface PayjoinLeaseRecord {
  readonly lockIdHex: string;
  readonly txid: string;
  readonly vout: number;
}

export interface PayjoinSendRecord {
  readonly id: string;
  /** Client-chosen id that makes a retried send request idempotent. */
  readonly requestId?: string;
  readonly createdAt: number;
  /** Epoch ms after which the fallback is broadcast if no proposal arrived. */
  readonly deadline: number;
  readonly bip21: string;
  readonly address: string;
  /** Decimal sat string (JSON has no bigint). */
  readonly amountSat: string;
  readonly satPerVbyte: number;
  /** lnd's funded PSBT before signing: the source of our inputs' signing
   * metadata, which a payjoin proposal strips. */
  readonly fundedPsbtHex: string;
  /** Signed original PSBT, offered to the receiver. */
  readonly originalPsbtHex: string;
  /** Fully signed original transaction: the receiver holds it too. */
  readonly fallbackTxHex: string;
  readonly fallbackTxid: string;
  readonly leases: readonly PayjoinLeaseRecord[];
  /** payjoin SDK sender session event log, replayed on resume. */
  readonly senderEvents: readonly string[];
  readonly phase: PayjoinSendPhase;
}

export interface PayjoinJournal {
  put(record: PayjoinSendRecord): Promise<void>;
  get(id: string): Promise<PayjoinSendRecord | undefined>;
  list(): Promise<PayjoinSendRecord[]>;
}

const ID_PATTERN = /^[0-9a-f-]{36}$/;

/**
 * Write `data` to `target` so that after a crash or power loss the file
 * holds either the old or the new contents, never a torn or empty one:
 * fsync the temp file, rename it over the target, fsync the directory.
 */
export async function writeFileDurably(target: string, data: string): Promise<void> {
  const tmp = `${target}.tmp`;
  const file = await open(tmp, 'w', 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(tmp, target);
  const dir = await open(join(target, '..'), 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export class JsonFilePayjoinJournal implements PayjoinJournal {
  constructor(private readonly dirPath: string) {}

  private path(id: string): string {
    if (!ID_PATTERN.test(id)) throw new Error(`invalid payjoin send id: ${id}`);
    return join(this.dirPath, `${id}.json`);
  }

  async put(record: PayjoinSendRecord): Promise<void> {
    await mkdir(this.dirPath, { recursive: true, mode: 0o700 });
    await writeFileDurably(this.path(record.id), JSON.stringify(record, null, 2));
  }

  async get(id: string): Promise<PayjoinSendRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.path(id), 'utf8')) as PayjoinSendRecord;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err; // a corrupt record must surface, never read as "no send"
    }
  }

  async list(): Promise<PayjoinSendRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.dirPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const records: PayjoinSendRecord[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const record = await this.get(name.slice(0, -'.json'.length));
      if (record !== undefined) records.push(record);
    }
    return records.sort((a, b) => a.createdAt - b.createdAt);
  }
}
