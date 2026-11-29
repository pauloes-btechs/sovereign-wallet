/**
 * The only module that touches the payjoin SDK (rust-payjoin compiled to
 * WASM, npm `payjoin`). The SDK does no I/O itself: it hands back the
 * OHTTP-encapsulated request and we send it through the fetch we are given,
 * which in the bridge is the egress-policy fetch. The SDK speaks BIP 77
 * (async payjoin through a directory + OHTTP relay) only; a BIP 78 (v1)
 * endpoint is reported as not payjoin-capable and the caller sends normally.
 */
import { payjoin, uniffiInitAsync } from 'payjoin';

let ready: Promise<void> | undefined;
const init = (): Promise<void> => (ready ??= uniffiInitAsync());

export type ParsedBip21 =
  | { readonly kind: 'payjoin'; readonly address: string; readonly amountSat: bigint | undefined }
  | { readonly kind: 'plain'; readonly address: string; readonly amountSat: bigint | undefined; readonly reason: string };

/** Parse a BIP 21 URI and say whether it can be paid with BIP 77 payjoin. */
export async function parseBip21(bip21: string): Promise<ParsedBip21> {
  await init();
  const uri = payjoin.Uri.parse(bip21);
  const base = { address: uri.address(), amountSat: uri.amountSats() };
  try {
    uri.checkPjSupported();
  } catch (err) {
    return { kind: 'plain', ...base, reason: `no BIP 77 payjoin endpoint in this URI (${errorText(err)})` };
  }
  return { kind: 'payjoin', ...base };
}

/** Sender session event log, persisted by the caller before each step. */
export interface SenderEventLog {
  load(): Promise<readonly string[]>;
  append(event: string): Promise<void>;
}

export interface PayjoinSenderSession {
  /** Offer the original PSBT to the receiver. No-op once already offered. */
  offer(): Promise<void>;
  /** One poll of the receiver's mailbox: the proposal PSBT once it exists. */
  poll(): Promise<Uint8Array | undefined>;
}

export interface SessionTransport {
  readonly relayUrl: string;
  readonly fetch: typeof fetch;
}

export class PayjoinProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayjoinProtocolError';
  }
}

/**
 * The SDK throws tagged enums (`SenderPersistedError.Fatal`) whose detail
 * sits in `inner`, ending in an object whose toString() is the Rust error
 * message. Walk down to it so the user sees why payjoin fell back.
 */
export function errorText(err: unknown, depth = 0): string {
  if (typeof err !== 'object' || err === null) return String(err);
  const tag = 'tag' in err && typeof err.tag === 'string' ? err.tag : undefined;
  if (depth < 5 && 'inner' in err) {
    const inner: unknown = Array.isArray(err.inner) ? err.inner[0] : err.inner;
    if (inner !== undefined) {
      const detail = errorText(inner, depth + 1);
      return tag !== undefined && !detail.startsWith(tag) ? `${tag}: ${detail}` : detail;
    }
  }
  if (err instanceof Error && err.message !== '') return err.message;
  const text = String(err);
  if (text !== '[object Object]' && text !== '') return text;
  return tag ?? 'unknown payjoin error';
}

function persisterFor(log: SenderEventLog): payjoin.JsonSenderSessionPersisterAsync {
  return {
    save: (event) => log.append(event),
    load: async () => [...(await log.load())],
    close: async () => undefined,
  };
}

/** The directory holds a poll open for up to 30s; anything past this is a
 * stalled relay, and waiting on it would push the fallback past its time. */
const REQUEST_TIMEOUT_MS = 60_000;

async function postOhttp(t: SessionTransport, req: payjoin.Request): Promise<ArrayBuffer> {
  const res = await t.fetch(req.url, {
    method: 'POST',
    headers: { 'Content-Type': req.contentType },
    body: new Uint8Array(req.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new PayjoinProtocolError(`payjoin relay answered HTTP ${res.status}`);
  return res.arrayBuffer();
}

class SdkSenderSession implements PayjoinSenderSession {
  constructor(
    private state: { readonly tag: 'offer'; readonly session: payjoin.WithReplyKeyLike } | { readonly tag: 'poll'; readonly session: payjoin.PollingForProposalLike },
    private readonly persister: payjoin.JsonSenderSessionPersisterAsync,
    private readonly transport: SessionTransport,
  ) {}

  async offer(): Promise<void> {
    if (this.state.tag === 'poll') return;
    const session = this.state.session;
    const { request, ohttpCtx } = session.createV2PostRequest(this.transport.relayUrl);
    const body = await postOhttp(this.transport, request);
    const polling = await session.processResponse(body, ohttpCtx).saveAsync(this.persister);
    this.state = { tag: 'poll', session: polling };
  }

  async poll(): Promise<Uint8Array | undefined> {
    if (this.state.tag === 'offer') throw new PayjoinProtocolError('poll before the original PSBT was offered');
    const session = this.state.session;
    const { request, ohttpCtx } = session.createPollRequest(this.transport.relayUrl);
    const body = await postOhttp(this.transport, request);
    const outcome = await session.processResponse(body, ohttpCtx).saveAsync(this.persister);
    if (payjoin.PollingForProposalTransitionOutcome.Progress.instanceOf(outcome)) {
      return Buffer.from(outcome.inner.psbtBase64, 'base64');
    }
    if (payjoin.PollingForProposalTransitionOutcome.Stasis.instanceOf(outcome)) {
      this.state = { tag: 'poll', session: outcome.inner.inner };
      return undefined;
    }
    throw new PayjoinProtocolError('unknown payjoin poll outcome');
  }
}

/**
 * Start a sender session for a signed original PSBT. Output substitution is
 * always disabled: the receiver may add its input but can never change the
 * payee output we checked against the wallet's send guards.
 */
export async function openSenderSession(input: {
  readonly originalPsbt: Uint8Array;
  readonly bip21: string;
  readonly amountSat: bigint;
  readonly minFeeRateSatPerVbyte: number;
  readonly log: SenderEventLog;
  readonly transport: SessionTransport;
}): Promise<PayjoinSenderSession> {
  await init();
  const persister = persisterFor(input.log);
  const uri = payjoin.Uri.parse(input.bip21).checkPjSupported().setAmountSats(input.amountSat);
  // BIP 77 fee rates are sat per 1000 weight units: 1 sat/vB = 250 sat/kwu.
  const minFeeRateSatPerKwu = BigInt(Math.ceil(input.minFeeRateSatPerVbyte * 250));
  const session = await new payjoin.SenderBuilder(Buffer.from(input.originalPsbt).toString('base64'), uri)
    .alwaysDisableOutputSubstitution()
    .buildRecommended(minFeeRateSatPerKwu)
    .saveAsync(persister);
  return new SdkSenderSession({ tag: 'offer', session }, persister, input.transport);
}

/** Resume a session from its event log, or undefined if it can no longer progress. */
export async function resumeSenderSession(input: {
  readonly log: SenderEventLog;
  readonly transport: SessionTransport;
}): Promise<PayjoinSenderSession | undefined> {
  await init();
  const persister = persisterFor(input.log);
  const state = (await payjoin.replaySenderEventLogAsync(persister)).state();
  if (payjoin.SendSession.WithReplyKey.instanceOf(state)) {
    return new SdkSenderSession({ tag: 'offer', session: state.inner.inner }, persister, input.transport);
  }
  if (payjoin.SendSession.PollingForProposal.instanceOf(state)) {
    return new SdkSenderSession({ tag: 'poll', session: state.inner.inner }, persister, input.transport);
  }
  return undefined;
}
