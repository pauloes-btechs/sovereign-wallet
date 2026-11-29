# Privacy

What leaves the device, where it goes, and what never does. Enforced by
`packages/privacy` (egress policy engine, endpoint registry, Tor transport)
and verified by tests, not promises.

## The invariants

- **No telemetry.** No analytics, no crash reporting, no usage metrics.
- **No account registration.** No email, no identity service, no sync account.
- **No undisclosed egress.** Every network endpoint the wallet can contact is
  declared in the disclosed-endpoint registry in `packages/privacy`; any
  endpoint not in the registry is blocked (fail-closed).

## How enforcement works

1. **Disclosed registry.** Remote endpoints live in one registry module.
   Application code cannot hard-code a remote host — a CI test scans runtime
   source for http(s) host literals and fails the build if any appears
   outside the registry. (A documentation URL in a config comment is enough
   to fail this scan — the rule is deliberately mechanical.)
2. **Fail-closed policy engine.** Network requests flow through the policy
   engine; unknown destinations are denied, not warned about.
3. **Egress-detection test.** Integration tests run wallet components against
   an instrumented environment and assert no connection attempt reaches an
   undisclosed host.
4. **Tor transport (optional).** Users who need network-level privacy can
   route supported connections over Tor.

## What the wallet talks to, by mode

The provider contract's `operatorDependencies[]` is the runtime source of
truth — the UI renders it verbatim in onboarding and help.

### Mode A (Wavelength/Ark)

| Dependency | Needed for | Consequence if down |
| --- | --- | --- |
| Ark operator | VTXO batching/refresh, operator-side restore scan | Background refresh pauses; funds move to at-risk state; unilateral exit (wallet-side) still available |
| Swap server | Lightning send/receive via atomic swaps | Lightning swaps unavailable; on-chain Bitcoin unaffected |
| Esplora endpoint (waved `lwwallet` backend) | Chain data for the waved daemon | Configurable at setup |

### Mode B (litd)

| Dependency | Needed for | Consequence if down |
| --- | --- | --- |
| Bitcoin network (Neutrino filters by default; optional bitcoind full node) | Sync, broadcast | Wallet cannot sync or broadcast |
| User's own litd (mobile, via LNC relay) | Mobile Mode B access | Mobile access down; desktop unaffected |
| LNC relay (Lightning Labs-documented transport) | Mobile pairing transport | E2E-encrypted relay only — sees no wallet data; pairing fails offline |
| Loop/Pool services (optional liquidity) | Swaps, leases | Liquidity features degrade; nothing executes without explicit user action |
| Payjoin OHTTP relay (optional, user-chosen; none by default) | Payjoin sends (BIP 77): offering the transaction to a receiver's payjoin directory and collecting its answer | Payjoin sends fall back to an ordinary transaction; nothing else is affected |

## Payjoin sends (Mode B desktop)

A payjoin (BIP 77, via the `payjoin` SDK from rust-payjoin) has the receiver
add an input of its own, so the transaction no longer shows that every input
belongs to the sender. What leaves the device:

- **Only to the relay you set.** The wallet ships with no relay; payjoin is
  off until you enter one on the Privacy page. The relay is registered with
  the egress policy at that moment and is the only host payjoin contacts.
  The receiver's directory is reached through it, never directly.
- **What each party sees.** The relay sees your IP address but only
  OHTTP-encrypted bytes. The directory sees the encrypted payment but not
  your IP address. The receiver sees the transaction you offer, which is a
  fully signed ordinary payment to it.
- **What the receiver cannot do.** Change the payee output: output
  substitution is always disabled, so the address checked by the send guards
  (including the BIP-360 refusal) is the one paid.
- **Always one payment.** If the receiver does not answer before the
  deadline, or anything in the payjoin fails, the signed ordinary
  transaction is broadcast instead. Both spend the same coins, so at most
  one can confirm. The send's state, including that fallback transaction,
  is kept in the bridge data directory (`bridge/payjoin/`, files mode 0600)
  so a restart resumes it rather than losing or repeating it.

## Data at rest

All local databases are SQLCipher-encrypted (see
[SECURITY](SECURITY.md)); the database key is held in the platform secure
storage (Keychain / Credential Manager / Secret Service). Payment-intent
state — including destination strings — lives in the same encrypted store.

## What this document does not claim

Wallet privacy against the parties listed above (the Ark operator, swap
server, and Bitcoin peers) is bounded by their role — a wallet using an Ark
operator reveals what any Ark client must. The invariant here is narrower
and absolute: nothing is collected, nothing is transmitted beyond the
disclosed endpoints, and the user can verify both claims in the registry and
the egress test.

Related: [SECURITY](SECURITY.md) · [UPSTREAM_INTEGRATIONS](UPSTREAM_INTEGRATIONS.md)
