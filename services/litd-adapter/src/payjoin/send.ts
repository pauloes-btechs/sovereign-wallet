/**
 * Payjoin sends (BIP 77) over lnd's PSBT surface.
 *
 *   fund + sign original (fallback) → persist → offer to receiver → poll
 *     → proposal: lnd signs it → persist "publishing payjoin" → broadcast
 *     → no proposal by the deadline, or any payjoin failure:
 *         persist "publishing fallback" → broadcast the original
 *
 * The payment the user authorized always goes out, as a payjoin when the
 * receiver cooperates and as an ordinary transaction otherwise. Both
 * transactions spend the same inputs, so they cannot both confirm. Every
 * phase is persisted before it is acted on; `resumeAll` continues any send
 * an earlier process left unfinished, and only ever re-broadcasts a
 * transaction it already recorded.
 */
import { randomUUID } from 'node:crypto';

import { PublishRefusedError, type PsbtOps } from '../psbt.js';

import type { PayjoinJournal, PayjoinRoute, PayjoinSendPhase, PayjoinSendRecord } from './journal.js';
import { errorText, type PayjoinSenderSession, type SenderEventLog, type SessionTransport } from './protocol.js';
import { restoreSenderInputs } from './restore-inputs.js';
import { txidOfRawTx } from './txid.js';

export interface PayjoinProtocol {
  open(input: {
    readonly originalPsbt: Uint8Array;
    readonly bip21: string;
    readonly amountSat: bigint;
    readonly minFeeRateSatPerVbyte: number;
    readonly log: SenderEventLog;
    readonly transport: SessionTransport;
  }): Promise<PayjoinSenderSession>;
  resume(input: { readonly log: SenderEventLog; readonly transport: SessionTransport }): Promise<PayjoinSenderSession | undefined>;
}

export interface PayjoinSendDeps {
  readonly psbt: PsbtOps;
  readonly journal: PayjoinJournal;
  readonly protocol: PayjoinProtocol;
  /** The configured OHTTP relay, or undefined when payjoin is off. */
  readonly transport: () => SessionTransport | undefined;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollIntervalMs?: number;
  /** Wait before republishing after lnd was unreachable (default 30s). */
  readonly retryMs?: number;
}

export interface PayjoinSendRequest {
  /** Client-chosen id: a retried request with the same id returns the
   * existing send instead of funding a second payment. */
  readonly requestId?: string;
  readonly bip21: string;
  /** Already checked by the caller against the wallet's send guards. */
  readonly address: string;
  readonly amountSat: bigint;
  readonly satPerVbyte: number;
  readonly timeoutSec: number;
}

export interface PayjoinSendView {
  readonly id: string;
  readonly createdAt: number;
  readonly deadline: number;
  readonly address: string;
  readonly amountSat: string;
  readonly fallbackTxid: string;
  readonly phase:
    | { readonly kind: 'awaiting-receiver' }
    | { readonly kind: 'publishing'; readonly route: PayjoinRoute; readonly reason?: string }
    | { readonly kind: 'sent'; readonly route: PayjoinRoute; readonly txid: string; readonly reason?: string }
    | { readonly kind: 'needs-recovery'; readonly message: string };
}

export const PAYJOIN_TIMEOUT_SEC = { min: 30, max: 3600, default: 300 } as const;
/**
 * How long lnd holds the inputs past the deadline. The receiver keeps a
 * fully signed original it can broadcast at any time, so the coins must not
 * be spent on anything else while the outcome is open, including after a
 * refused broadcast (needs-recovery). They are never released early.
 */
const LEASE_HOLD_SEC = 24 * 60 * 60;

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const bytes = (h: string): Uint8Array => Buffer.from(h, 'hex');
const message = (err: unknown): string => errorText(err);

/** A failure before anything was persisted or offered: no payment can result. */
export class PayjoinNotStartedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayjoinNotStartedError';
  }
}

export function viewOf(record: PayjoinSendRecord): PayjoinSendView {
  const phase = record.phase;
  return {
    id: record.id,
    createdAt: record.createdAt,
    deadline: record.deadline,
    address: record.address,
    amountSat: record.amountSat,
    fallbackTxid: record.fallbackTxid,
    phase:
      phase.kind === 'publishing'
        ? { kind: 'publishing', route: phase.route, ...(phase.reason !== undefined ? { reason: phase.reason } : {}) }
        : phase,
  };
}

export class PayjoinSends {
  private readonly running = new Map<string, Promise<void>>();
  private readonly starting = new Map<string, Promise<PayjoinSendView>>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly retryMs: number;
  private stopped = false;

  constructor(private readonly deps: PayjoinSendDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.pollIntervalMs = deps.pollIntervalMs ?? 1_000;
    this.retryMs = deps.retryMs ?? 30_000;
  }

  /**
   * Fund and sign the fallback, persist it, then negotiate in the background.
   * Throws PayjoinNotStartedError when it fails before the send exists.
   */
  async start(req: PayjoinSendRequest): Promise<PayjoinSendView> {
    const requestId = req.requestId;
    if (requestId === undefined) return this.startOnce(req);
    const inFlight = this.starting.get(requestId);
    if (inFlight !== undefined) return inFlight;
    // Registered before the first await, so a concurrent retry joins this
    // attempt instead of racing it.
    const work = (async () => {
      const existing = (await this.deps.journal.list()).find((r) => r.requestId === requestId);
      return existing !== undefined ? viewOf(existing) : this.startOnce(req);
    })().finally(() => this.starting.delete(requestId));
    this.starting.set(requestId, work);
    return work;
  }

  private async startOnce(req: PayjoinSendRequest): Promise<PayjoinSendView> {
    if (this.stopped) throw new PayjoinNotStartedError('the bridge is shutting down');
    if (this.deps.transport() === undefined) throw new PayjoinNotStartedError('payjoin is off: no OHTTP relay is configured');
    if (!Number.isInteger(req.timeoutSec) || req.timeoutSec < PAYJOIN_TIMEOUT_SEC.min || req.timeoutSec > PAYJOIN_TIMEOUT_SEC.max) {
      throw new PayjoinNotStartedError(`timeoutSec must be an integer from ${PAYJOIN_TIMEOUT_SEC.min} to ${PAYJOIN_TIMEOUT_SEC.max}`);
    }
    if (!Number.isInteger(req.satPerVbyte) || req.satPerVbyte < 1) {
      throw new PayjoinNotStartedError('satPerVbyte must be a whole number, 1 or more');
    }
    let funded: Awaited<ReturnType<PsbtOps['fundPsbt']>>;
    try {
      funded = await this.deps.psbt.fundPsbt({
        outputs: { [req.address]: req.amountSat },
        satPerVbyte: BigInt(req.satPerVbyte),
        minConfs: 1,
        lockExpirationSeconds: BigInt(req.timeoutSec + LEASE_HOLD_SEC),
      });
    } catch (err) {
      throw new PayjoinNotStartedError(`lnd could not fund the payment: ${message(err)}`);
    }
    // Nothing has been offered yet: on any failure from here until the
    // record is written, release the coins.
    const abandon = async (what: string, err: unknown): Promise<never> => {
      try {
        await this.deps.psbt.releaseLeases(funded.leases);
      } catch (releaseErr) {
        process.stderr.write(`payjoin: releasing leases after "${what}" failed: ${message(releaseErr)}\n`);
      }
      throw new PayjoinNotStartedError(`${what}: ${message(err)}`);
    };
    let signed: { readonly signedPsbt: Uint8Array; readonly rawTx: Uint8Array };
    try {
      signed = await this.deps.psbt.finalizePsbt(funded.psbt);
    } catch (err) {
      return abandon('lnd could not sign the payment', err);
    }
    const createdAt = this.now();
    const record: PayjoinSendRecord = {
      id: randomUUID(),
      ...(req.requestId !== undefined ? { requestId: req.requestId } : {}),
      createdAt,
      deadline: createdAt + req.timeoutSec * 1_000,
      bip21: req.bip21,
      address: req.address,
      amountSat: req.amountSat.toString(),
      satPerVbyte: req.satPerVbyte,
      fundedPsbtHex: hex(funded.psbt),
      originalPsbtHex: hex(signed.signedPsbt),
      fallbackTxHex: hex(signed.rawTx),
      fallbackTxid: txidOfRawTx(signed.rawTx),
      leases: funded.leases.map((l) => ({ lockIdHex: hex(l.lockId), txid: l.txid, vout: l.vout })),
      senderEvents: [],
      phase: { kind: 'awaiting-receiver' },
    };
    try {
      await this.deps.journal.put(record);
    } catch (err) {
      return abandon('the send could not be recorded', err);
    }
    this.spawn(record);
    return viewOf(record);
  }

  /** Continue every send a previous process left unfinished. */
  async resumeAll(): Promise<void> {
    for (const record of await this.deps.journal.list()) {
      if (record.phase.kind === 'awaiting-receiver' || record.phase.kind === 'publishing') this.spawn(record);
    }
  }

  async get(id: string): Promise<PayjoinSendView | undefined> {
    const record = await this.deps.journal.get(id);
    return record === undefined ? undefined : viewOf(record);
  }

  async list(): Promise<PayjoinSendView[]> {
    return (await this.deps.journal.list()).map(viewOf);
  }

  /** Stop driving sends (shutdown). Records stay as they are; the next
   * process resumes them. */
  stop(): void {
    this.stopped = true;
  }

  /** Resolves once every running send has stopped (tests, shutdown). */
  async settled(): Promise<void> {
    await Promise.all([...this.running.values()]);
  }

  private spawn(record: PayjoinSendRecord): void {
    if (this.running.has(record.id)) return;
    const job = (async () => {
      let current = record;
      while (!this.stopped) {
        try {
          await this.drive(current);
          return;
        } catch (err) {
          // The journal could not be written. Retry from whatever phase it
          // last holds, which is where a restart would pick it up too.
          process.stderr.write(`payjoin send ${record.id} paused, retrying: ${message(err)}\n`);
          await this.sleep(this.retryMs);
          current = (await this.deps.journal.get(record.id).catch(() => undefined)) ?? current;
        }
      }
    })().finally(() => this.running.delete(record.id));
    this.running.set(record.id, job);
  }

  private async drive(initial: PayjoinSendRecord): Promise<void> {
    let record = initial;
    while (!this.stopped) {
      if (record.phase.kind === 'awaiting-receiver') {
        record = await this.negotiate(record);
      } else if (record.phase.kind === 'publishing') {
        try {
          record = await this.publish(record, record.phase);
        } catch (err) {
          // lnd did not answer. The record still says "publishing" this exact
          // transaction, so trying again can only ever send it once.
          process.stderr.write(`payjoin send ${record.id}: lnd unreachable, retrying: ${message(err)}\n`);
          await this.sleep(this.retryMs);
        }
      } else {
        return;
      }
    }
  }

  private async transition(record: PayjoinSendRecord, phase: PayjoinSendPhase): Promise<PayjoinSendRecord> {
    const next = { ...record, phase };
    await this.deps.journal.put(next);
    return next;
  }

  private fallback(record: PayjoinSendRecord, reason: string): Promise<PayjoinSendRecord> {
    return this.transition(record, { kind: 'publishing', route: 'fallback', txHex: record.fallbackTxHex, reason });
  }

  private async negotiate(initial: PayjoinSendRecord): Promise<PayjoinSendRecord> {
    let record = initial;
    const transport = this.deps.transport();
    if (transport === undefined) return this.fallback(record, 'payjoin was turned off before the receiver answered');
    // Resumed after the deadline: offering again would only add egress.
    if (this.now() >= record.deadline) return this.fallback(record, 'the receiver did not answer before the deadline');
    const log: SenderEventLog = {
      load: async () => record.senderEvents,
      append: async (event) => {
        record = { ...record, senderEvents: [...record.senderEvents, event] };
        await this.deps.journal.put(record);
      },
    };

    let proposal: Uint8Array | undefined;
    try {
      const session =
        record.senderEvents.length === 0
          ? await this.deps.protocol.open({
              originalPsbt: bytes(record.originalPsbtHex),
              bip21: record.bip21,
              amountSat: BigInt(record.amountSat),
              minFeeRateSatPerVbyte: record.satPerVbyte,
              log,
              transport,
            })
          : await this.deps.protocol.resume({ log, transport });
      if (session === undefined) return this.fallback(record, 'the payjoin session could not be resumed');
      await session.offer();
      while (proposal === undefined && this.now() < record.deadline && !this.stopped) {
        // Turning payjoin off or changing the relay ends this send's contact
        // with the old relay at once.
        if (this.deps.transport()?.relayUrl !== transport.relayUrl) {
          return this.fallback(record, 'the payjoin relay was changed or turned off before the receiver answered');
        }
        proposal = await session.poll();
        if (proposal === undefined) await this.sleep(this.pollIntervalMs);
      }
    } catch (err) {
      return this.fallback(record, `payjoin failed: ${message(err)}`);
    }
    // Shutting down is not the receiver failing to answer: leave the send
    // waiting, and the next process resumes polling until the deadline.
    if (proposal === undefined && this.stopped && this.now() < record.deadline) return record;
    if (proposal === undefined) return this.fallback(record, 'the receiver did not answer before the deadline');

    let restored: ReturnType<typeof restoreSenderInputs>;
    try {
      restored = restoreSenderInputs(bytes(record.fundedPsbtHex), proposal);
    } catch (err) {
      return this.fallback(record, `the receiver's proposal is unusable: ${message(err)}`);
    }
    // A proposal without an input from the receiver is not a payjoin: send
    // the original rather than claim a privacy gain that did not happen.
    if (restored.receiverInputs === 0) return this.fallback(record, 'the receiver did not add an input of its own');
    let rawTx: Uint8Array;
    try {
      ({ rawTx } = await this.deps.psbt.finalizePsbt(restored.psbt));
    } catch (err) {
      return this.fallback(record, `lnd could not sign the receiver's proposal: ${message(err)}`);
    }
    return this.transition(record, { kind: 'publishing', route: 'payjoin', txHex: hex(rawTx) });
  }

  private async publish(
    record: PayjoinSendRecord,
    phase: Extract<PayjoinSendPhase, { kind: 'publishing' }>,
  ): Promise<PayjoinSendRecord> {
    const raw = bytes(phase.txHex);
    try {
      await this.deps.psbt.publishTransaction(raw, `sovereign:payjoin:${record.id}`);
    } catch (err) {
      if (!(err instanceof PublishRefusedError)) throw err; // unreachable: drive retries
      if (phase.route === 'payjoin') {
        return this.fallback(record, `lnd refused the payjoin transaction: ${err.publishError}`);
      }
      // The coins stay leased: the receiver holds this signed transaction and
      // can still broadcast it, so they must not fund a second payment.
      return this.transition(record, { kind: 'needs-recovery', message: err.publishError });
    }
    return this.transition(record, {
      kind: 'sent',
      route: phase.route,
      txid: txidOfRawTx(raw),
      ...(phase.reason !== undefined ? { reason: phase.reason } : {}),
    });
  }
}
