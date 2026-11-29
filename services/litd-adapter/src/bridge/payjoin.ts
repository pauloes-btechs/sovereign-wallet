/**
 * Payjoin (BIP 77) sends for the desktop bridge: the OHTTP relay setting,
 * the egress policy that lets exactly that relay through, and the HTTP
 * routes. Same auth and transport as every other bridge route.
 *
 *   GET  /payjoin/config               { relayUrl, disclosure }
 *   PUT  /payjoin/config               { relayUrl: string | null }
 *   POST /onchain/payjoin/inspect      { bip21 } → can this URI be paid with payjoin?
 *   POST /onchain/payjoin/send         { bip21, amountSat?, satPerVbyte, timeoutSec? }
 *   GET  /onchain/payjoin/sends        every payjoin send, oldest first
 *   GET  /onchain/payjoin/sends/:id    one send
 *
 * The wallet ships with no relay: the user chooses one, and it is the only
 * remote host payjoin contacts (the receiver's directory is reached through
 * it). Until a relay is set, payjoin is off and sends go out as ordinary
 * transactions through /onchain/send.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createPolicyFetch, isLoopbackHost, SecurityPolicyEngine } from '@sovereign/privacy';

import { JsonFilePayjoinJournal, writeFileDurably } from '../payjoin/journal.js';
import { openSenderSession, parseBip21, resumeSenderSession, type ParsedBip21 } from '../payjoin/protocol.js';
import { PAYJOIN_TIMEOUT_SEC, PayjoinNotStartedError, PayjoinSends, type PayjoinSendView } from '../payjoin/send.js';
import type { PsbtOps } from '../psbt.js';

import { requireSendableAddress } from './address-policy.js';
import { NO_ROUTE } from './subserver-routes.js';
import { BridgeRequestError } from './session.js';

type Json = Record<string, unknown>;

export const PAYJOIN_RELAY_DISCLOSURE =
  'Payjoin sends go through this OHTTP relay. The relay sees your IP address and which payjoin directory you are ' +
  "reaching, but not the payment; the receiver's directory sees the encrypted payment but not your IP address. " +
  'The receiver gets a signed ordinary transaction for the payment, which it can broadcast at any time.';

export interface PayjoinConfigView {
  readonly relayUrl: string | null;
  readonly disclosure: string;
}

export interface PayjoinInspectView {
  readonly payjoin: boolean;
  readonly address: string;
  readonly amountSat: string | null;
  readonly reason?: string;
}

/** https only, except plain http to a loopback relay (regtest). */
export function parseRelayUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new BridgeRequestError(400, 'relayUrl must be a URL');
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new BridgeRequestError(400, 'relayUrl must use https (plain http is allowed only for a relay on this machine)');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new BridgeRequestError(400, 'relayUrl must not contain credentials, a query or a fragment');
  }
  // The payjoin SDK addresses the relay by origin only (it builds
  // <origin>/<directory>), so a path would never be used.
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new BridgeRequestError(400, 'relayUrl must be just the relay origin (scheme, host and optional port), with no path');
  }
  return url.origin;
}

/** PsbtOps that asks the session for lnd's WalletKit on every call, so a
 * send started before a restart of lnd still reaches the current one. */
function lazyPsbtOps(get: () => Promise<PsbtOps>): PsbtOps {
  return {
    fundPsbt: async (input) => (await get()).fundPsbt(input),
    finalizePsbt: async (psbt) => (await get()).finalizePsbt(psbt),
    publishTransaction: async (raw, label) => (await get()).publishTransaction(raw, label),
    releaseLeases: async (leases) => (await get()).releaseLeases(leases),
  };
}

export class BridgePayjoin {
  private relayUrl: string | undefined;
  private policyFetch: typeof fetch | undefined;
  private readonly configPath: string;
  readonly sends: PayjoinSends;

  constructor(
    private readonly options: {
      readonly dataDir: string;
      readonly psbt: () => Promise<PsbtOps>;
      /** Network fetch under the policy (test seam). */
      readonly fetchImpl?: typeof fetch;
    },
  ) {
    this.configPath = join(options.dataDir, 'payjoin', 'config.json');
    this.sends = new PayjoinSends({
      psbt: lazyPsbtOps(options.psbt),
      journal: new JsonFilePayjoinJournal(join(options.dataDir, 'payjoin', 'sends')),
      protocol: { open: openSenderSession, resume: resumeSenderSession },
      transport: () =>
        this.relayUrl === undefined || this.policyFetch === undefined ? undefined : { relayUrl: this.relayUrl, fetch: this.policyFetch },
    });
  }

  /** Load the saved relay. Call once at startup, before any route. */
  async load(): Promise<void> {
    let saved: unknown;
    try {
      saved = JSON.parse(await readFile(this.configPath, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const relay = typeof saved === 'object' && saved !== null && 'relayUrl' in saved ? saved.relayUrl : undefined;
    this.apply(typeof relay === 'string' ? parseRelayUrl(relay) : undefined);
  }

  config(): PayjoinConfigView {
    return { relayUrl: this.relayUrl ?? null, disclosure: PAYJOIN_RELAY_DISCLOSURE };
  }

  async setRelay(relayUrl: string | undefined): Promise<PayjoinConfigView> {
    const parsed = relayUrl === undefined ? undefined : parseRelayUrl(relayUrl);
    await mkdir(join(this.options.dataDir, 'payjoin'), { recursive: true, mode: 0o700 });
    await writeFileDurably(this.configPath, JSON.stringify({ relayUrl: parsed ?? null }, null, 2));
    this.apply(parsed);
    return this.config();
  }

  private apply(relayUrl: string | undefined): void {
    this.relayUrl = relayUrl;
    if (relayUrl === undefined) {
      this.policyFetch = undefined;
      return;
    }
    // A fresh engine per relay: the previous relay stops being reachable the
    // moment it is replaced.
    const engine = new SecurityPolicyEngine().registerUrl(relayUrl, {
      id: 'payjoin-ohttp-relay',
      purpose: PAYJOIN_RELAY_DISCLOSURE,
      allowTor: true,
    });
    this.policyFetch = createPolicyFetch(engine, this.options.fetchImpl);
  }

  async inspect(bip21: string): Promise<PayjoinInspectView> {
    const parsed = await this.parse(bip21);
    return {
      payjoin: parsed.kind === 'payjoin',
      address: parsed.address,
      amountSat: parsed.amountSat?.toString() ?? null,
      ...(parsed.kind === 'plain' ? { reason: parsed.reason } : {}),
    };
  }

  async send(input: {
    readonly requestId?: string;
    readonly bip21: string;
    readonly amountSat: bigint | undefined;
    readonly satPerVbyte: number;
    readonly timeoutSec: number;
  }): Promise<PayjoinSendView> {
    if (this.relayUrl === undefined) throw new BridgeRequestError(409, 'payjoin is off: set an OHTTP relay first');
    const parsed = await this.parse(input.bip21);
    if (parsed.kind !== 'payjoin') throw new BridgeRequestError(400, parsed.reason);
    // The same guard as /onchain/send. Output substitution is disabled for
    // every payjoin send, so the receiver cannot swap this address later.
    const address = requireSendableAddress(parsed.address);
    if (parsed.amountSat !== undefined && input.amountSat !== undefined && parsed.amountSat !== input.amountSat) {
      throw new BridgeRequestError(400, `amountSat ${input.amountSat} does not match the ${parsed.amountSat} sat the payment request asks for`);
    }
    const amountSat = parsed.amountSat ?? input.amountSat;
    if (amountSat === undefined || amountSat <= 0n) throw new BridgeRequestError(400, 'amountSat is required when the payment request has no amount');
    try {
      return await this.sends.start({
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
        bip21: input.bip21,
        address,
        amountSat,
        satPerVbyte: input.satPerVbyte,
        timeoutSec: input.timeoutSec,
      });
    } catch (err) {
      // Failed before the send existed: nothing was offered or broadcast.
      // 422 so the app knows it can safely say "not sent".
      if (err instanceof PayjoinNotStartedError) throw new BridgeRequestError(422, err.message);
      throw err;
    }
  }

  private async parse(bip21: string): Promise<ParsedBip21> {
    try {
      return await parseBip21(bip21);
    } catch {
      throw new BridgeRequestError(400, 'not a valid bitcoin: payment request');
    }
  }
}

function str(body: Json, field: string): string {
  const v = body[field];
  if (typeof v !== 'string' || v.trim() === '') throw new BridgeRequestError(400, `${field} is required`);
  return v.trim();
}

function optionalSat(body: Json, field: string): bigint | undefined {
  const v = body[field];
  if (v === undefined || v === null || v === '') return undefined;
  if ((typeof v !== 'string' && typeof v !== 'number') || !/^\d+$/.test(String(v))) {
    throw new BridgeRequestError(400, `${field} must be a whole number of sats`);
  }
  return BigInt(v);
}

function wholeSatPerVbyte(body: Json, field: string): number {
  const v = Number(body[field]);
  if (body[field] === undefined || !Number.isInteger(v) || v < 1) throw new BridgeRequestError(400, `${field} must be a whole number, 1 or more`);
  return v;
}

const REQUEST_ID = /^[0-9a-f-]{36}$/i;

function optionalRequestId(body: Json): string | undefined {
  const v = body['requestId'];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !REQUEST_ID.test(v)) throw new BridgeRequestError(400, 'requestId must be a UUID');
  return v.toLowerCase();
}

/** Returns the JSON body to send, or NO_ROUTE when the path isn't a payjoin route. */
export async function routePayjoin(
  payjoin: BridgePayjoin,
  method: string,
  path: string,
  post: () => Promise<Json>,
): Promise<unknown> {
  if (method === 'GET' && path === '/payjoin/config') return payjoin.config();
  if (method === 'PUT' && path === '/payjoin/config') {
    const relay = (await post()).relayUrl;
    if (relay !== null && typeof relay !== 'string') throw new BridgeRequestError(400, 'relayUrl must be a URL or null');
    return payjoin.setRelay(relay === null || relay.trim() === '' ? undefined : relay);
  }
  if (method === 'POST' && path === '/onchain/payjoin/inspect') return payjoin.inspect(str(await post(), 'bip21'));
  if (method === 'POST' && path === '/onchain/payjoin/send') {
    const body = await post();
    const timeout = body.timeoutSec === undefined ? PAYJOIN_TIMEOUT_SEC.default : Number(body.timeoutSec);
    if (!Number.isInteger(timeout) || timeout < PAYJOIN_TIMEOUT_SEC.min || timeout > PAYJOIN_TIMEOUT_SEC.max) {
      throw new BridgeRequestError(400, `timeoutSec must be a whole number from ${PAYJOIN_TIMEOUT_SEC.min} to ${PAYJOIN_TIMEOUT_SEC.max}`);
    }
    const requestId = optionalRequestId(body);
    return payjoin.send({
      ...(requestId !== undefined ? { requestId } : {}),
      bip21: str(body, 'bip21'),
      amountSat: optionalSat(body, 'amountSat'),
      satPerVbyte: wholeSatPerVbyte(body, 'satPerVbyte'),
      timeoutSec: timeout,
    });
  }
  if (method === 'GET' && path === '/onchain/payjoin/sends') return { sends: await payjoin.sends.list() };
  const one = /^\/onchain\/payjoin\/sends\/([0-9a-f-]{36})$/.exec(path);
  if (method === 'GET' && one !== null) {
    const view = await payjoin.sends.get(one[1] ?? '');
    if (view === undefined) throw new BridgeRequestError(404, 'no payjoin send with that id');
    return view;
  }
  return NO_ROUTE;
}
