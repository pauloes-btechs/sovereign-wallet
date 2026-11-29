/**
 * Payjoin (BIP 77) on the on-chain Send tab: which path a `bitcoin:` payment
 * request takes, and what to tell the user about a send in each phase the
 * bridge reports. Payjoin is claimed only when the bridge says the payjoin
 * transaction was the one broadcast (route 'payjoin').
 */
import type { PayjoinInspectView, PayjoinSendView } from '../../../modeb/bridge-client.js';

/** How long the bridge waits for the receiver before sending the ordinary transaction. */
export const PAYJOIN_WAIT_SEC = 300;

export const PAYJOIN_DEMO_TEXT = "Payment requests and payjoin aren't available in the replayed demo. Paste a plain address instead.";

export const isPaymentRequest = (value: string): boolean => /^bitcoin:/i.test(value.trim());

/**
 * 'payjoin': send through /onchain/payjoin/send. 'needs-relay': the request
 * offers payjoin but no relay is set, so it goes out as an ordinary send.
 * 'plain': an ordinary send (no payjoin offered, or the setting is unknown).
 */
export function sendRoute(inspect: PayjoinInspectView | undefined, relayUrl: string | null | undefined): 'payjoin' | 'needs-relay' | 'plain' {
  if (inspect?.payjoin !== true || relayUrl === undefined) return 'plain';
  return relayUrl === null ? 'needs-relay' : 'payjoin';
}

export interface PayjoinStatus {
  readonly state: 'waiting' | 'sent' | 'refused';
  readonly title: string;
  readonly body: string;
  readonly txid?: string;
  /** lnd's message, shown verbatim. */
  readonly message?: string;
}

/** "4:05" until the deadline, never negative. */
export function timeLeft(deadline: number, now: number): string {
  const s = Math.max(0, Math.ceil((deadline - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function payjoinStatus(view: PayjoinSendView, now = Date.now()): PayjoinStatus {
  const p = view.phase;
  switch (p.kind) {
    case 'awaiting-receiver':
      return {
        state: 'waiting',
        title: 'Waiting for the receiver',
        body:
          now < view.deadline
            ? `Your node signed an ordinary transaction and offered it to the receiver through your relay. If they don't answer in ${timeLeft(view.deadline, now)}, the ordinary transaction is sent instead.`
            : "The receiver didn't answer in time. Your node is sending the ordinary transaction instead.",
      };
    case 'publishing':
      return p.route === 'payjoin'
        ? { state: 'waiting', title: 'Broadcasting the payjoin', body: 'The receiver answered. Your node is broadcasting the payjoin transaction.' }
        : { state: 'waiting', title: 'Broadcasting the ordinary transaction', body: fallbackReason(p.reason) };
    case 'sent':
      return p.route === 'payjoin'
        ? {
            state: 'sent',
            title: 'Sent as a payjoin',
            body: 'The receiver added a coin of their own, so this transaction does not show that every input is yours.',
            txid: p.txid,
          }
        : { state: 'sent', title: 'Sent as an ordinary transaction', body: fallbackReason(p.reason), txid: p.txid };
    case 'needs-recovery':
      return {
        state: 'refused',
        title: 'lnd refused this send',
        body:
          "lnd didn't accept the transaction for broadcast. Don't send this payment again: the receiver already holds a signed copy and can still broadcast it. The coins it uses stay locked for 24 hours so they can't pay twice.",
        message: p.message,
      };
  }
}

function fallbackReason(reason: string | undefined): string {
  return reason === undefined ? 'Payjoin did not happen.' : `Payjoin did not happen: ${reason}`;
}
