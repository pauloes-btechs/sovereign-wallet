import { describe, expect, it } from 'vitest';

import { isWalletNotSyncedError, retryWhileWalletSyncing } from './integration/helpers.js';

const NOT_SYNCED = new Error('channels cannot be created before the wallet is fully synced');

describe('retryWhileWalletSyncing (integration helper)', () => {
  it('recognises only LND’s wallet-not-synced refusal', () => {
    expect(isWalletNotSyncedError(NOT_SYNCED)).toBe(true);
    expect(isWalletNotSyncedError(new Error('peer is not online'))).toBe(false);
    expect(isWalletNotSyncedError('channels cannot be created before the wallet is fully synced')).toBe(false);
  });

  it('retries while the wallet is syncing, then returns the result', async () => {
    let calls = 0;
    const out = await retryWhileWalletSyncing('open', async () => {
      calls += 1;
      if (calls < 3) throw NOT_SYNCED;
      return 'chanpoint';
    }, 5_000, 1);
    expect(out).toBe('chanpoint');
    expect(calls).toBe(3);
  });

  it('throws any other error at once, without retrying', async () => {
    let calls = 0;
    await expect(
      retryWhileWalletSyncing('open', async () => {
        calls += 1;
        throw new Error('insufficient funds');
      }, 5_000, 1),
    ).rejects.toThrow('insufficient funds');
    expect(calls).toBe(1);
  });

  it('gives up after the deadline', async () => {
    await expect(
      retryWhileWalletSyncing('open', async () => {
        throw NOT_SYNCED;
      }, 20, 1),
    ).rejects.toThrow(/open: wallet still not synced after 20ms/);
  });
});
