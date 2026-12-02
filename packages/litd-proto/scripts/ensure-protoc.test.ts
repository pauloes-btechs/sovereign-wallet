import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain ESM script module, no type declarations
import { ensureProtoc } from './ensure-protoc.mjs';

interface Run {
  status: number | null;
  output: string;
}

function scripted(runs: Run[]): { runVersion: () => Run; calls: () => number } {
  let i = 0;
  return {
    runVersion: () => {
      const r = runs[Math.min(i, runs.length - 1)];
      i++;
      if (r === undefined) throw new Error('no scripted run');
      return r;
    },
    calls: () => i,
  };
}

describe('ensureProtoc', () => {
  it('retries a transient download failure, then succeeds (issue #62: HTTP 618)', () => {
    const sleeps: number[] = [];
    const s = scripted([
      { status: 1, output: '@protobuf-ts/protoc failed to download protoc v36.2. Error: HTTP 618' },
      { status: 0, output: 'libprotoc 36.2\n' },
    ]);
    const version: unknown = ensureProtoc({ runVersion: s.runVersion, sleep: (ms: number) => sleeps.push(ms), baseDelayMs: 10 });
    expect(version).toBe('libprotoc 36.2');
    expect(s.calls()).toBe(2);
    expect(sleeps).toEqual([10]);
  });

  it('does not retry when protoc is already installed', () => {
    const s = scripted([{ status: 0, output: 'libprotoc 36.2' }]);
    ensureProtoc({ runVersion: s.runVersion, sleep: () => undefined });
    expect(s.calls()).toBe(1);
  });

  it('gives up after the attempt limit with the last error, instead of looping', () => {
    const s = scripted([{ status: 1, output: 'HTTP 503' }]);
    expect(() => ensureProtoc({ runVersion: s.runVersion, sleep: () => undefined, attempts: 3 })).toThrow(
      /after 3 attempts: HTTP 503/,
    );
    expect(s.calls()).toBe(3);
  });
});
