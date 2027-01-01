# Upstream Integrations

Every third-party component this wallet touches: what is pinned, what it is
trusted for, how it is integrated, and its status in this build.

**Pin policy.** Exact versions for wallet engines and sidecars (hash-locked in
`sidecars.lock.json` and `scripts/fetch-waved.mjs`); range pins for shell/UI
tooling resolved to an exact version in `pnpm-lock.yaml`. Version bumps
require a green golden test of the consumed surface. Upstream APIs in this
ecosystem move — re-pin deliberately, never by accident.

**License policy.** MIT or permissively dual-licensed components only; AGPL
components are not linked. Licenses below were verified from the npm
registry, crates.io, and the upstream signed release manifests (retrieval
dates in §Verification).

**Egress policy.** Every network endpoint the wallet contacts appears in the
`packages/privacy` disclosed registry and is asserted by the egress test —
no undisclosed egress, no telemetry.

## Wallet engines & daemons

| Component | Upstream repo | Version (verified) | Capability | Integration method | License | Dependencies | Platforms | Limitations | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| litd (Lightning Terminal) | `lightninglabs/lightning-terminal` | v0.18.0 — bundles LND v0.22.0-beta, tapd v0.9.0, Loop v0.36.2, Pool v0.7.4, Faraday v0.2.21; signed SHA256 manifest verified (`scripts/verify-release.mjs`); hashes locked in `sidecars.lock.json` | Mode B engine: LND node, channels, Loop/Pool liquidity, Taproot Assets, node analytics | Tauri sidecar (`litd-<triple>`), managed by `packages/daemon-lifecycle`; gRPC via protobuf-ts on vendored protos | MIT (full LICENSE read) | Neutrino needs a compact-filter source (our regtest harness uses btcd); full-node mode needs bitcoind | Windows, macOS, Linux (x64/arm64 per lock file) | Remote mode needs external LND ≥ v0.19.0 with `rpcmiddleware.enable`; breaking-change cadence ~6–12 months | Implemented (desktop) |
| LND (inside litd) | `lightninglabs/lnd` | v0.22.0-beta (via litd pin) | Node core: on-chain, channels, invoices, SCB backup | Vendored `lightning.proto` + `walletunlocker.proto` at the litd tag → generated TS in `packages/litd-proto` | MIT | gRPC runtime `@grpc/grpc-js` | As litd | `rpc.proto` must be re-pinned per litd release | Implemented |
| Neutrino (CDNSync) | part of LND | v0.21 line | Desktop SPV light-client sync; minutes-scale fresh sync | Via litd pin | MIT | Compact block filters | As litd | SPV trust model — disclosed in onboarding; needs a filter source | Implemented (default backend) |
| Loop / AutoLoop | `lightninglabs/loop` | v0.36.2-beta (bundled in litd; go.mod revision resolved when litd is built) | Loop In/Out swaps + built-in automation | litd gRPC surface, wrapped by `packages/liquidity` | MIT | litd | As litd | Swap costs displayed live; AutoLoop is opt-in, budget-governed | Implemented |
| Pool | `lightninglabs/pool` | v0.7.4-beta (bundled in litd v0.18.0) | Leased inbound liquidity market | litd gRPC surface behind market-availability detection | MIT | litd | As litd | Live market depth unverifiable from docs; thin market is a first-class UI state | Implemented (optional behind availability detection) |
| Taproot Assets (tapd) | `lightninglabs/taproot-assets` | v0.9.0 (bundled in litd v0.18.0) | Asset issuance, transfer, proofs | litd gRPC surface (`services/litd-adapter`) | MIT | litd | As litd | Asset channels are experimental (peer lockstep, RFQ oracle, seed-only recovery impossible) — behind a flag, off by default; proof backup mandatory | L1 implemented; asset channels experimental/off |
| Faraday | `lightninglabs/faraday` | v0.2.21-alpha (bundled in litd v0.18.0) | Node/channel analytics | litd gRPC surface | MIT | litd | As litd | Analytics only | Implemented (feeds Mode B health views) |
| Wavelength SDK | `lightninglabs/wavelength` | v0.2.1 (patch over v0.2.0, the first public mainnet release; APIs explicitly unstable) | Mode A engine: Ark VTXOs, on-chain Bitcoin, swap-based Lightning | `@lightninglabs/wavelength-core` npm package; ALL contact isolated in `services/wavelength-adapter` | MIT | Ark operator + swap server (disclosed verbatim via capability contract) | Browser WASM (documented), React Native; **no documented desktop runtime** | Unstable APIs — CI re-pin job + golden tests of the consumed surface; seed restore must complete before VTXO batch expiry | Implemented (adapter + Mode A flows) |
| waved (Wavelength daemon) | `lightninglabs/wavelength` (same release) | v0.2.1, commit `76fabd0` (`waved --version` verified on Linux 2026-11-16) | Mode A desktop daemon | Tauri sidecar, hash-pinned from the signed upstream release manifest | MIT | Same operator dependencies as the SDK; local RPC + health server loopback-only | Per-triple release assets (linux/mac/win) | No documented desktop runtime upstream — sidecar behavior validated during implementation (AV false positives watched); `lwwallet` backend needs `--wallet.esploraurl` | Implemented (desktop Mode A) |
| LNC (`@lightninglabs/lnc-web`) | `lightninglabs/lnc-web` | 0.3.6-alpha | Mode B mobile: pairing to the user's own litd | npm package in `services/litd-adapter` (dev dep of the mobile stack) | MIT | 10-word pairing phrase, PAKE+Noise relay | Web/Node runtime; used by mobile Mode B | Alpha line; sessions are macaroon-scoped and revocable | Implemented (mobile Mode B) |

## Shell & platform

| Component | Upstream repo | Version (verified) | Capability | Integration method | License | Dependencies | Platforms | Limitations | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Tauri 2 | `tauri-apps/tauri` | core 2.x (stable 2.12.x line) | Desktop shell: sidecar bundling, updater, CSP | Rust crate + `@tauri-apps/api` / `cli` npm | Apache-2.0 OR MIT (crates.io) | Rust toolchain; platform WebView | Windows, macOS, Linux | No litd-specific sidecar precedent — Zap Desktop (archived) proved the pattern | Implemented |
| tauri-plugin-shell | `tauri-apps/plugins-workspace` | 2.x (2.6.0 line) | Sidecar process spawn from the shell | Tauri plugin | Apache-2.0 OR MIT (crates.io) | Tauri 2 | As Tauri | Sidecar args are listen-arg fuzzed | Implemented |
| rusqlite + SQLCipher | `rusqlite` crate | 0.39.x, `bundled-sqlcipher-vendored-openssl` feature | Encrypted-at-rest local databases | Rust crate (vendored SQLCipher + OpenSSL build) | MIT (crates.io); SQLCipher BSD-style license upstream | OpenSSL (vendored) | As Tauri | Bundled build adds compile time | Implemented |
| keyring | `open-source-cooperative/keyring-rs` (crate `keyring`) | 3.x (3.6.3 line) | DB key custody in platform secure storage | Per-platform feature gates: `apple-native`, `windows-native`, `linux-native` | MIT OR Apache-2.0 (crates.io) | macOS Keychain / Windows Credential Manager / Secret Service | Per-platform backends | Linux Secret Service requires a keyring daemon | Implemented |
| React Native | `facebook/react-native` | 0.88.1 (New Architecture) | Mobile shell | npm + native projects (`apps/mobile/android`, `apps/mobile/ios`) | MIT | Hermes, JDK 21 (Android), Xcode + CocoaPods (iOS) | Android, iOS | Mode B is LNC-only — no LND-in-app; debug dev builds load JS from Metro | Implemented (dev builds) |
| React | `facebook/react` | 18.3.x (desktop) / 19.3.x (mobile) | UI runtime | npm | MIT | — | — | — | Implemented |

## Domain dependencies

| Component | Upstream repo | Version (verified) | Capability | Integration method | License | Dependencies | Platforms | Limitations | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| protobuf-ts | `timostamm/protobuf-ts` | 2.11.x | gRPC TS client for LND protos | `@protobuf-ts/runtime`, `runtime-rpc`, `grpc-transport` | Apache-2.0 AND BSD-3-Clause (npm) | protoc at generate time | — | grpc-web rejected (no bidi streaming) — desktop uses local gRPC | Implemented |
| payjoin (Payjoin Dev Kit) | `payjoin/rust-payjoin` (`payjoin-ffi/javascript`) | npm `payjoin` 0.26.0 (exact; SLSA provenance) | BIP 77 payjoin sends (Mode B desktop) | WASM bindings, sans-I/O: the bridge sends each OHTTP request itself through the egress policy (`services/litd-adapter/src/payjoin/protocol.ts`) | MIT OR Apache-2.0 (per the repo's `payjoin-ffi/LICENSE.md`; the npm metadata declares none) | `@ubjs/core` 0.31.0-3, MPL-2.0, used unmodified (pinned by a pnpm override). The package also lists a git-hosted build tool (`uniffi-bindgen-react-native`) that it never imports at runtime; a pnpm override removes it so no git dependency or install script runs | Node (bridge) | Sends only; BIP 78 (v1) endpoints are not supported by the SDK and fall back to an ordinary send. Receiving needs OHTTP key bootstrapping through the relay, which the JS SDK does not do | Implemented |
| @scure/btc-signer | `paulmillr/scure-btc-signer` | 2.4.1 (exact; SLSA provenance) | PSBT field editing: restores our inputs' signing metadata on a payjoin proposal before lnd signs it | `Transaction.fromPSBT` / `updateInput` (`payjoin/restore-inputs.ts`) | MIT | `@noble/*`, `@scure/base` | Node (bridge) | — | Implemented |

## Development / test tooling (not shipped)

| Component | Upstream repo | Version | Capability | License | Status |
| --- | --- | --- | --- | --- | --- |
| Vite | `vitejs/vite` | 6.x (desktop) / 7.x (mobile preview) | Frontend bundler | MIT | Implemented |
| Vitest | `vitest-dev/vitest` | 3.2.x | Unit/integration test runner | MIT | Implemented |
| Playwright | `microsoft/playwright` | 1.50.x | Desktop e2e + visual evidence | Apache-2.0 | Implemented |
| Storybook | `storybookjs/storybook` | 10.6.x | UI component workshop | MIT | Implemented |
| btcd (regtest filter source) | `btcsuite/btcd` | v0.26.2 (pinned in CI) | BIP157 compact-filter source for Neutrino tests | MIT | Implemented (test harness only) |

## Unavailable / not integrated

| Component | Reason | Status |
| --- | --- | --- |
| Apple Developer signing / notarization credentials | No certificate exists (external blocker — owner: Pauloes); macOS artifacts ship unsigned with Gatekeeper guidance in [RELEASE](RELEASE.md) | Unavailable — documented blocker |
| Android Play Store / Apple App Store accounts | Same external blocker; dev builds only | Unavailable — documented blocker |
| Store-tier mobile release builds (bundled JS) | Blocked by the same signing/store credentials; debug dev builds are the current artifact | Unavailable — documented blocker |
| grpc-web | Rejected by design — no bidirectional streaming for LND RPC | Not integrated (by design) |
| Telemetry / analytics / account services | Violates the no-telemetry, no-registration invariant | Not integrated (by design) |

## Verification

- litd v0.18.0: `manifest-v0.18.0.txt` signature (`manifest-ViktorT-11-v0.18.0.sig`,
  key `C20A78516A0944900EBFCA29961CC8259AE675D4`, made 2026-12-18) verified by
  `scripts/verify-release.mjs` on 2026-12-22; hashes committed in
  `sidecars.lock.json` and re-checked against the signed manifest on every CI
  run (Release signatures job). The linux-x64 asset was downloaded and matched
  its pinned hash. The upstream watch (issue #81) found the regenerated
  clients needed code changes (WalletKit lease-lifetime fields, new Invoice
  fields and the PENDING_SETTLE state) and LND 0.22 refusing channel opens
  until the wallet is synced; both are addressed with the bump.
- litd v0.17.11 (previous pin): signature by the same key, made 2026-11-11,
  verified 2026-11-17 (issue #51).
- waved v0.2.1 (re-pinned from v0.2.0 on 2026-11-16 alongside
  `@lightninglabs/wavelength-core@0.2.1`, whose `RUNTIME_MANIFEST_VERSION`
  names it): signed release manifest (`manifest-v0.2.1.txt`, good signatures
  by bhandras + sputn1ck, keys in `scripts/release-keys/` unchanged since v0.2.0) —
  all five per-triple binary hashes in `scripts/fetch-waved.mjs` checked
  against the downloaded assets; `--version` smoke and the real-daemon
  lifecycle/persistence suite verified on Linux 2026-11-16. The SDK package
  diff over 0.2.0 is the version constant plus a `mainnet` network preset,
  which the adapter does not use (mainnet stays behind `allowMainnet`).
- npm licenses: `npm view <pkg>@<version> license` (retrieved 2026-10-31).
- Rust crate licenses: crates.io API (retrieved 2026-10-31).
- Lightning Labs component versions/licenses: verified research artifacts
  of 2026-10-30 (litd/LND/Neutrino, Loop/Pool/Taproot Assets, Wavelength).
