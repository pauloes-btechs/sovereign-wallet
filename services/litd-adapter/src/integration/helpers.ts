import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// services/litd-adapter/src/integration/helpers.ts -> monorepo root (4 up)
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/**
 * Path of the checksum-verified litd sidecar binary.
 * Default target matches scripts/fetch-sidecars.mjs on linux-x64; override
 * with SOVEREIGN_LITD_BIN on other platforms or layouts.
 */
export function sidecarBinaryPath(): string {
  const binaryPath =
    process.env['SOVEREIGN_LITD_BIN'] ??
    path.join(repoRoot, 'apps/desktop/src-tauri/binaries/litd-x86_64-unknown-linux-gnu');
  if (!existsSync(binaryPath)) {
    throw new Error(
      `litd sidecar binary not found at ${binaryPath} — run \`pnpm sidecar:fetch\` or set SOVEREIGN_LITD_BIN`,
    );
  }
  return binaryPath;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Poll an async probe until it resolves, or throw after the deadline with
 * the last error attached. For surfaces that become ready asynchronously —
 * litd's proxied-LND sub-server answers "lnd is not ready" until its
 * connection to the remote node is up, seconds after the TLS channel does.
 */
export async function pollUntil<T>(what: string, probe: () => Promise<T>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      return await probe();
    } catch (err) {
      lastErr = err;
      await sleep(250);
    }
  }
  throw new Error(
    `timed out waiting for ${what}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

/**
 * Settle `work` or reject after `ms` with an error naming `what`. Unlike a
 * bare Promise.race against a resolving timer, a deadline is a FAILURE: a
 * step that overruns is reported instead of silently skipped.
 */
export function withDeadline<T>(what: string, work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * LND's refusal to open a channel while its wallet catches up with the chain
 * (rpcserver canOpenChannel). LND 0.22 checks this through btcwallet's
 * SyncInfo, which goes briefly unsynced each time a Neutrino node learns of
 * new blocks — even after GetInfo reported synced_to_chain. The check runs
 * before any funding, so retrying the open has no side effects.
 */
export function isWalletNotSyncedError(err: unknown): boolean {
  return err instanceof Error && /channels cannot be created before the wallet is fully synced/.test(err.message);
}

/** Run `open`, retrying only while LND reports its wallet is still syncing; any other error is thrown at once. */
export async function retryWhileWalletSyncing<T>(what: string, open: () => Promise<T>, timeoutMs: number, intervalMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await open();
    } catch (err) {
      if (!isWalletNotSyncedError(err)) throw err;
      if (Date.now() >= deadline) {
        throw new Error(`${what}: wallet still not synced after ${timeoutMs}ms: ${err instanceof Error ? err.message : String(err)}`);
      }
      await sleep(intervalMs);
    }
  }
}
