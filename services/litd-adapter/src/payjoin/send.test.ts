import { readFileSync } from 'node:fs';

import { Transaction } from '@scure/btc-signer';
import { describe, expect, it } from 'vitest';

import { PublishRefusedError, type FinalizedPsbt, type FundedPsbt, type PsbtOps, type UtxoLease } from '../psbt.js';

import type { PayjoinJournal, PayjoinSendRecord } from './journal.js';
import type { PayjoinSenderSession, SenderEventLog } from './protocol.js';
import { PayjoinSends, type PayjoinProtocol } from './send.js';
import { txidOfRawTx } from './txid.js';

const fixture = (name: string): Uint8Array => Buffer.from(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8').trim(), 'hex');
const FUNDED = fixture('funded.psbt.hex');
const PROPOSAL = fixture('proposal.psbt.hex');
// Two distinct real transactions stand in for "fallback" and "payjoin".
const FALLBACK_TX = Buffer.from(
  '02000000000101673c78ce88851109a92413184403bfeaa58b9b8f0bced7200f3570ac335c3b770000000000ffffffff0240e20100000000001600145755cff1a73fe2f5890059a947340988d3949c9ea60e042a010000001600144ae3e0e4ed4e70fb6d9b72581702bff6de00e53a02483045022100d3683924ad50b7a8f26cec781c449b86374c40e50161a5e1dd78dbe1d54c13a5022067f33e78d76970f76b7e1ed25035566ab0c3a0a156b0be6510b0892aee6e419f0121032e811f7767a8aa08972b78d8b265d6bed3416bd10dc45ddafa15ef834b5f899300000000',
  'hex',
);
const PAYJOIN_TX = Buffer.from(
  '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff1802800008fc4f210d15afd10e0b2f503253482f627463642fffffffff0100f2052a01000000160014fd43c5eb7322d7bd9f43c280860d5e89aae4fbbc00000000',
  'hex',
);
const LEASE: UtxoLease = { lockId: new Uint8Array([7]), txid: 'ab'.repeat(32), vout: 0 };
const BIP21 = 'bitcoin:bcrt1qdest?amount=0.002&pj=HTTPS://DIRECTORY.EXAMPLE/ABC';
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const leaseKey = (l: UtxoLease): string => `${hex(l.lockId)}/${l.txid}:${l.vout}`;

class MemoryJournal implements PayjoinJournal {
  readonly records = new Map<string, PayjoinSendRecord>();
  readonly history: PayjoinSendRecord[] = [];
  async put(record: PayjoinSendRecord): Promise<void> {
    this.records.set(record.id, record);
    this.history.push(record);
  }
  async get(id: string): Promise<PayjoinSendRecord | undefined> {
    return this.records.get(id);
  }
  async list(): Promise<PayjoinSendRecord[]> {
    return [...this.records.values()];
  }
}

interface FakeLnd extends PsbtOps {
  readonly published: string[];
  readonly released: UtxoLease[][];
  readonly finalizedInputs: Uint8Array[];
  /** Phase recorded in the journal at the moment each publish was called. */
  readonly phaseAtPublish: string[];
}

function fakeLnd(
  journal: MemoryJournal,
  opts: { publish?: (tx: string, attempt: number) => void; finalizeProposal?: () => FinalizedPsbt } = {},
): FakeLnd {
  const published: string[] = [];
  const phaseAtPublish: string[] = [];
  const released: UtxoLease[][] = [];
  const finalizedInputs: Uint8Array[] = [];
  let attempts = 0;
  return {
    published,
    released,
    finalizedInputs,
    phaseAtPublish,
    fundPsbt: async (): Promise<FundedPsbt> => ({ psbt: FUNDED, changeOutputIndex: 1, leases: [LEASE] }),
    finalizePsbt: async (psbt) => {
      finalizedInputs.push(psbt);
      if (hex(psbt) === hex(FUNDED)) return { signedPsbt: psbt, rawTx: FALLBACK_TX };
      return opts.finalizeProposal?.() ?? { signedPsbt: psbt, rawTx: PAYJOIN_TX };
    },
    publishTransaction: async (raw) => {
      const record = [...journal.records.values()][0];
      phaseAtPublish.push(record === undefined ? 'none' : `${record.phase.kind}:${'route' in record.phase ? record.phase.route : ''}`);
      opts.publish?.(hex(raw), attempts++);
      published.push(hex(raw));
    },
    releaseLeases: async (leases) => {
      released.push([...leases]);
    },
  };
}

/** A receiver that answers on the Nth poll (or never), driven through the real event-log plumbing. */
function fakeProtocol(opts: { answerOnPoll?: number; offerThrows?: Error; resumable?: boolean; proposal?: Uint8Array } = {}): PayjoinProtocol & { readonly calls: string[] } {
  const calls: string[] = [];
  const session = (log: SenderEventLog): PayjoinSenderSession => {
    let polls = 0;
    return {
      offer: async () => {
        calls.push('offer');
        if (opts.offerThrows !== undefined) throw opts.offerThrows;
        await log.append('{"posted":true}');
      },
      poll: async () => {
        polls++;
        calls.push('poll');
        return opts.answerOnPoll !== undefined && polls >= opts.answerOnPoll ? (opts.proposal ?? PROPOSAL) : undefined;
      },
    };
  };
  return {
    calls,
    open: async ({ log }) => {
      calls.push('open');
      await log.append('{"created":true}');
      return session(log);
    },
    resume: async ({ log }) => {
      calls.push(`resume:${(await log.load()).length}`);
      return opts.resumable === false ? undefined : session(log);
    },
  };
}

function clock(start = 1_000_000): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
}

function setup(opts: Parameters<typeof fakeProtocol>[0] & { lnd?: Parameters<typeof fakeLnd>[1]; relay?: boolean } = {}) {
  const journal = new MemoryJournal();
  const lnd = fakeLnd(journal, opts.lnd);
  const protocol = fakeProtocol(opts);
  const time = clock();
  const sends = new PayjoinSends({
    psbt: lnd,
    journal,
    protocol,
    transport: () => (opts.relay === false ? undefined : { relayUrl: 'https://relay.example', fetch }),
    now: time.now,
    sleep: time.sleep,
    pollIntervalMs: 1_000,
    retryMs: 5_000,
  });
  return { journal, lnd, protocol, sends, time };
}

const request = { bip21: BIP21, address: 'bcrt1qdest', amountSat: 200_000n, satPerVbyte: 2, timeoutSec: 60 } as const;

describe('PayjoinSends', () => {
  it('broadcasts the payjoin when the receiver answers, recording it before the broadcast', async () => {
    const { sends, lnd, journal } = setup({ answerOnPoll: 3 });
    const started = await sends.start(request);
    await sends.settled();

    expect(lnd.published).toEqual([hex(PAYJOIN_TX)]);
    expect(lnd.phaseAtPublish).toEqual(['publishing:payjoin']);
    expect(await sends.get(started.id)).toMatchObject({
      fallbackTxid: txidOfRawTx(FALLBACK_TX),
      phase: { kind: 'sent', route: 'payjoin', txid: txidOfRawTx(PAYJOIN_TX) },
    });
    // The record (with the signed fallback) existed before the receiver was contacted.
    expect(journal.history[0]?.phase.kind).toBe('awaiting-receiver');
    expect(journal.history[0]?.senderEvents).toEqual([]);
  });

  it('gives lnd the proposal with our input metadata restored', async () => {
    const { sends, lnd } = setup({ answerOnPoll: 1 });
    await sends.start(request);
    await sends.settled();

    const signedForPayjoin = Transaction.fromPSBT(lnd.finalizedInputs[1] ?? new Uint8Array(), { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true });
    const ours = signedForPayjoin.getInput(1);
    expect(ours.sighashType).toBe(1);
    expect(ours.bip32Derivation?.length).toBe(1);
    // The receiver's finalized input is left exactly as it came.
    expect(signedForPayjoin.getInput(0).finalScriptWitness?.length).toBe(2);
  });

  it('broadcasts the fallback when the receiver does not answer before the deadline', async () => {
    const { sends, lnd } = setup();
    const started = await sends.start(request);
    await sends.settled();

    expect(lnd.published).toEqual([hex(FALLBACK_TX)]);
    expect(lnd.phaseAtPublish).toEqual(['publishing:fallback']);
    expect((await sends.get(started.id))?.phase).toEqual({
      kind: 'sent',
      route: 'fallback',
      txid: txidOfRawTx(FALLBACK_TX),
      reason: 'the receiver did not answer before the deadline',
    });
  });

  it('broadcasts the fallback, with the reason, when the relay cannot be reached', async () => {
    const { sends, lnd } = setup({ offerThrows: new Error('payjoin relay answered HTTP 502') });
    const started = await sends.start(request);
    await sends.settled();

    expect(lnd.published).toEqual([hex(FALLBACK_TX)]);
    expect((await sends.get(started.id))?.phase).toMatchObject({ kind: 'sent', route: 'fallback', reason: 'payjoin failed: payjoin relay answered HTTP 502' });
  });

  it('broadcasts the fallback when lnd cannot sign the proposal', async () => {
    const { sends, lnd } = setup({
      answerOnPoll: 1,
      lnd: {
        finalizeProposal: () => {
          throw new Error('PSBT is not finalizable');
        },
      },
    });
    const started = await sends.start(request);
    await sends.settled();

    expect(lnd.published).toEqual([hex(FALLBACK_TX)]);
    expect((await sends.get(started.id))?.phase).toMatchObject({ route: 'fallback', reason: "lnd could not sign the receiver's proposal: PSBT is not finalizable" });
  });

  it('falls back when lnd refuses the payjoin transaction', async () => {
    const { sends, lnd } = setup({
      answerOnPoll: 1,
      lnd: {
        publish: (tx) => {
          if (tx === hex(PAYJOIN_TX)) throw new PublishRefusedError('insufficient fee');
        },
      },
    });
    const started = await sends.start(request);
    await sends.settled();

    expect(lnd.published).toEqual([hex(FALLBACK_TX)]);
    expect((await sends.get(started.id))?.phase).toMatchObject({ route: 'fallback', reason: 'lnd refused the payjoin transaction: insufficient fee' });
  });

  it('needs recovery, and keeps the coins leased, when lnd refuses the fallback too', async () => {
    const { sends, lnd } = setup({
      lnd: {
        publish: () => {
          throw new PublishRefusedError('output already spent');
        },
      },
    });
    const started = await sends.start(request);
    await sends.settled();

    expect((await sends.get(started.id))?.phase).toEqual({ kind: 'needs-recovery', message: 'output already spent' });
    // The receiver holds the signed original and may still broadcast it:
    // freeing the coins would let a retry fund a second payment.
    expect(lnd.released).toEqual([]);
  });

  it('republishes the same transaction while lnd is unreachable, never a different one', async () => {
    const { sends, lnd } = setup({
      lnd: {
        publish: (_tx, attempt) => {
          if (attempt < 2) throw new Error('connect ECONNREFUSED');
        },
      },
    });
    const started = await sends.start(request);
    await sends.settled();

    expect(lnd.phaseAtPublish).toEqual(['publishing:fallback', 'publishing:fallback', 'publishing:fallback']);
    expect(lnd.published).toEqual([hex(FALLBACK_TX)]);
    expect((await sends.get(started.id))?.phase.kind).toBe('sent');
  });

  it('does not claim a payjoin when the receiver added no input', async () => {
    const { sends, lnd } = setup({ answerOnPoll: 1, proposal: FUNDED });
    const started = await sends.start(request);
    await sends.settled();

    expect(lnd.published).toEqual([hex(FALLBACK_TX)]);
    expect((await sends.get(started.id))?.phase).toMatchObject({ route: 'fallback', reason: 'the receiver did not add an input of its own' });
  });

  it('stops contacting the relay and falls back when payjoin is turned off mid-wait', async () => {
    let relay: string | undefined = 'https://relay.example';
    const journal = new MemoryJournal();
    const lnd = fakeLnd(journal);
    const protocol = fakeProtocol();
    const time = clock();
    const sends = new PayjoinSends({
      psbt: lnd,
      journal,
      protocol,
      transport: () => (relay === undefined ? undefined : { relayUrl: relay, fetch }),
      now: time.now,
      sleep: async (ms) => {
        await time.sleep(ms);
        relay = undefined;
      },
      pollIntervalMs: 1_000,
    });
    const started = await sends.start(request);
    await sends.settled();

    expect(protocol.calls.filter((c) => c === 'poll')).toEqual(['poll']);
    expect((await sends.get(started.id))?.phase).toMatchObject({ route: 'fallback', reason: 'the payjoin relay was changed or turned off before the receiver answered' });
  });

  it('returns the existing send for a repeated requestId instead of paying twice', async () => {
    const { sends, journal } = setup();
    const requestId = '33333333-3333-4333-8333-333333333333';
    const [a, b] = await Promise.all([sends.start({ ...request, requestId }), sends.start({ ...request, requestId })]);
    const c = await sends.start({ ...request, requestId });
    await sends.settled();

    expect(new Set([a.id, b.id, c.id]).size).toBe(1);
    expect(journal.records.size).toBe(1);
  });

  it('releases the coins when the send cannot be recorded, and reports it as not started', async () => {
    const journal = new MemoryJournal();
    const lnd = fakeLnd(journal);
    journal.put = async () => {
      throw new Error('ENOSPC');
    };
    const sends = new PayjoinSends({ psbt: lnd, journal, protocol: fakeProtocol(), transport: () => ({ relayUrl: 'https://relay.example', fetch }) });
    await expect(sends.start(request)).rejects.toMatchObject({ name: 'PayjoinNotStartedError', message: 'the send could not be recorded: ENOSPC' });
    expect(lnd.released.map((ls) => ls.map(leaseKey))).toEqual([[leaseKey(LEASE)]]);
  });

  it('keeps going after a failed journal write instead of stalling until restart', async () => {
    const { sends, journal, lnd } = setup();
    const put = journal.put.bind(journal);
    let failures = 0;
    journal.put = async (record) => {
      if (record.phase.kind === 'publishing' && failures++ === 0) throw new Error('EIO');
      return put(record);
    };
    const started = await sends.start(request);
    await sends.settled();

    expect(failures).toBeGreaterThan(1);
    expect(lnd.published).toEqual([hex(FALLBACK_TX)]);
    expect((await sends.get(started.id))?.phase.kind).toBe('sent');
  });

  it('refuses a fractional fee rate before funding', async () => {
    const { sends, lnd } = setup();
    await expect(sends.start({ ...request, satPerVbyte: 1.5 })).rejects.toThrow(/whole number/);
    expect(lnd.finalizedInputs).toEqual([]);
  });

  it('refuses to start when no relay is configured', async () => {
    const { sends, lnd } = setup({ relay: false });
    await expect(sends.start(request)).rejects.toThrow(/no OHTTP relay is configured/);
    expect(lnd.finalizedInputs).toEqual([]);
  });

  it('rejects a timeout outside the allowed range before funding anything', async () => {
    const { sends, lnd } = setup();
    await expect(sends.start({ ...request, timeoutSec: 5 })).rejects.toThrow(/timeoutSec/);
    expect(lnd.finalizedInputs).toEqual([]);
  });

  it('releases the leases when lnd cannot sign the original', async () => {
    const journal = new MemoryJournal();
    const lnd = fakeLnd(journal);
    const sends = new PayjoinSends({
      psbt: {
        ...lnd,
        finalizePsbt: async () => {
          throw new Error('wallet locked');
        },
      },
      journal,
      protocol: fakeProtocol(),
      transport: () => ({ relayUrl: 'https://relay.example', fetch }),
    });
    await expect(sends.start(request)).rejects.toThrow(/wallet locked/);
    expect(lnd.released.map((ls) => ls.map(leaseKey))).toEqual([[leaseKey(LEASE)]]);
    expect(journal.records.size).toBe(0);
  });
});

describe('PayjoinSends.resumeAll (after a restart)', () => {
  async function interrupted(phase: PayjoinSendRecord['phase'], over: Partial<PayjoinSendRecord> = {}) {
    const first = setup();
    const view = await first.sends.start(request);
    first.sends.stop();
    await first.sends.settled();
    const saved = await first.journal.get(view.id);
    if (saved === undefined) throw new Error('start() did not persist the send');
    const record: PayjoinSendRecord = { ...saved, ...over, phase };
    return record;
  }

  it('republishes the recorded transaction of a send that crashed mid-broadcast', async () => {
    const record = await interrupted({ kind: 'publishing', route: 'payjoin', txHex: hex(PAYJOIN_TX) });
    const { sends, journal, lnd, protocol } = setup();
    await journal.put(record);
    await sends.resumeAll();
    await sends.settled();

    expect(lnd.published).toEqual([hex(PAYJOIN_TX)]);
    expect(protocol.calls).toEqual([]);
    expect((await sends.get(record.id))?.phase).toMatchObject({ kind: 'sent', route: 'payjoin' });
  });

  it('resumes polling from the event log of a send still waiting for the receiver', async () => {
    const record = await interrupted({ kind: 'awaiting-receiver' }, { senderEvents: ['{"created":true}', '{"posted":true}'] });
    const { sends, journal, lnd, protocol } = setup({ answerOnPoll: 1 });
    await journal.put(record);
    await sends.resumeAll();
    await sends.settled();

    expect(protocol.calls[0]).toBe('resume:2');
    expect(protocol.calls).not.toContain('open');
    expect(lnd.published).toEqual([hex(PAYJOIN_TX)]);
  });

  it('sends the fallback without contacting the relay when resumed after the deadline', async () => {
    const record = await interrupted({ kind: 'awaiting-receiver' }, { senderEvents: ['{"created":true}', '{"posted":true}'], deadline: 0 });
    const { sends, journal, lnd, protocol } = setup({ answerOnPoll: 1 });
    await journal.put(record);
    await sends.resumeAll();
    await sends.settled();

    expect(protocol.calls).toEqual([]);
    expect(lnd.published).toEqual([record.fallbackTxHex]);
  });

  it('broadcasts the fallback when the session can no longer be resumed', async () => {
    const record = await interrupted({ kind: 'awaiting-receiver' }, { senderEvents: ['{"created":true}'] });
    const { sends, journal, lnd } = setup({ resumable: false });
    await journal.put(record);
    await sends.resumeAll();
    await sends.settled();

    expect(lnd.published).toEqual([record.fallbackTxHex]);
    expect((await sends.get(record.id))?.phase).toMatchObject({ route: 'fallback', reason: 'the payjoin session could not be resumed' });
  });

  it('leaves finished sends alone', async () => {
    const record = await interrupted({ kind: 'sent', route: 'payjoin', txid: txidOfRawTx(PAYJOIN_TX) });
    const { sends, journal, lnd, protocol } = setup();
    await journal.put(record);
    await sends.resumeAll();
    await sends.settled();

    expect(lnd.published).toEqual([]);
    expect(protocol.calls).toEqual([]);
  });

  it('does not fall back when the process stops while waiting', async () => {
    const { sends, lnd, journal } = setup();
    const view = await sends.start(request);
    sends.stop();
    await sends.settled();

    expect(lnd.published).toEqual([]);
    expect((await journal.get(view.id))?.phase.kind).toBe('awaiting-receiver');
  });
});
