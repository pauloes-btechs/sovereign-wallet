/**
 * Makes sure the protoc binary is installed before generation runs.
 *
 * @protobuf-ts/protoc downloads protoc from GitHub release assets the first
 * time it runs, and that download fails transiently (the 2026-12-01 upstream
 * watch got an HTTP 618 from release-assets.githubusercontent.com, issue #62).
 * Running `protoc --version` triggers only the install, so that step alone is
 * retried. Generation itself is never retried: a real proto or codegen error
 * still fails on the first attempt.
 *
 * @param {object} deps
 * @param {() => { status: number | null, output: string }} deps.runVersion
 *   runs `protoc --version` through the wrapper
 * @param {(ms: number) => void} deps.sleep
 * @param {number} [deps.attempts]
 * @param {number} [deps.baseDelayMs]
 * @returns {string} protoc's version line
 */
export function ensureProtoc({ runVersion, sleep, attempts = 3, baseDelayMs = 5000 }) {
  let last = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { status, output } = runVersion();
    if (status === 0) return output.trim();
    last = output.trim();
    if (attempt < attempts) {
      console.warn(`protoc install failed (attempt ${attempt}/${attempts}), retrying: ${last}`);
      sleep(baseDelayMs * attempt);
    }
  }
  throw new Error(`protoc could not be installed after ${attempts} attempts: ${last}`);
}

/** Blocking sleep for a plain-Node script. */
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
