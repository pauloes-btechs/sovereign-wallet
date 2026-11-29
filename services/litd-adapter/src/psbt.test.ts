import { describe, expect, it } from 'vitest';

import type { walletKit } from '@sovereign/litd-proto';

import { PublishRefusedError, psbtOpsFromClient, type WalletKitRpc } from './psbt.js';

const TXID = 'aa'.repeat(31) + '01';

function fakeWalletKit(publishError = ''): WalletKitRpc & { readonly calls: { fund: walletKit.FundPsbtRequest[]; release: walletKit.ReleaseOutputRequest[] } } {
  const calls = { fund: [] as walletKit.FundPsbtRequest[], release: [] as walletKit.ReleaseOutputRequest[] };
  return {
    calls,
    fundPsbt: async (input) => {
      calls.fund.push(input);
      return {
        response: {
          fundedPsbt: new Uint8Array([1, 2, 3]),
          changeOutputIndex: 1,
          lockedUtxos: [
            {
              id: new Uint8Array([9]),
              // lnd fills txid_bytes (little-endian), not txid_str, on leases.
              outpoint: { txidBytes: Buffer.from(TXID, 'hex').reverse(), txidStr: '', outputIndex: 2 },
              expiration: 0n,
              pkScript: new Uint8Array(),
              value: 50_000n,
              releaseAfterSpendConfs: 0,
              confirmedSpendHeight: 0,
            },
          ],
        },
      };
    },
    finalizePsbt: async () => ({ response: { signedPsbt: new Uint8Array([4]), rawFinalTx: new Uint8Array([5]) } }),
    publishTransaction: async () => ({ response: { publishError } }),
    releaseOutput: async (input) => {
      calls.release.push(input);
      return { response: { status: 'released' } };
    },
  };
}

describe('psbtOpsFromClient', () => {
  it('funds at the requested fee rate and reports leases in display txid order', async () => {
    const rpc = fakeWalletKit();
    const funded = await psbtOpsFromClient(rpc).fundPsbt({ outputs: { bcrt1qdest: 10_000n }, satPerVbyte: 3n, minConfs: 1 });

    expect(rpc.calls.fund[0]?.fees).toEqual({ oneofKind: 'satPerVbyte', satPerVbyte: 3n });
    expect(rpc.calls.fund[0]?.template).toEqual({ oneofKind: 'raw', raw: { inputs: [], outputs: { bcrt1qdest: 10_000n } } });
    expect(rpc.calls.fund[0]?.spendUnconfirmed).toBe(false);
    expect(funded.leases).toEqual([{ lockId: new Uint8Array([9]), txid: TXID, vout: 2 }]);
    expect(funded.changeOutputIndex).toBe(1);
  });

  it('throws when lnd refuses the broadcast in-band', async () => {
    const ops = psbtOpsFromClient(fakeWalletKit('insufficient fee'));
    await expect(ops.publishTransaction(new Uint8Array([5]), 'label')).rejects.toBeInstanceOf(PublishRefusedError);
    await expect(ops.publishTransaction(new Uint8Array([5]), 'label')).rejects.toThrow(/insufficient fee/);
  });

  it('publishes without error when lnd accepts', async () => {
    await expect(psbtOpsFromClient(fakeWalletKit()).publishTransaction(new Uint8Array([5]), 'label')).resolves.toBeUndefined();
  });

  it('releases each lease by lock id and outpoint', async () => {
    const rpc = fakeWalletKit();
    await psbtOpsFromClient(rpc).releaseLeases([{ lockId: new Uint8Array([9]), txid: TXID, vout: 2 }]);
    expect(rpc.calls.release).toEqual([
      { id: new Uint8Array([9]), outpoint: { txidBytes: new Uint8Array(), txidStr: TXID, outputIndex: 2 } },
    ]);
  });
});
