/**
 * PSBT operations over LND's walletrpc.WalletKit: fund, finalize, publish,
 * and release the UTXO leases FundPsbt takes. This is the on-chain surface
 * for sends that need the transaction before it is broadcast (payjoin),
 * where SendCoins would sign and broadcast in one step.
 *
 * Every call here needs only the `onchain` macaroon profile
 * (onchain:read/write).
 */
import type { walletKit } from '@sovereign/litd-proto';

import { createLitdTransport, type LitdConnectionOptions } from './client.js';

/** A UTXO lease FundPsbt took; released if the send is abandoned. */
export interface UtxoLease {
  readonly lockId: Uint8Array;
  /** Display-order txid (as lnd and explorers print it). */
  readonly txid: string;
  readonly vout: number;
}

export interface FundedPsbt {
  readonly psbt: Uint8Array;
  /** -1 when lnd added no change output. */
  readonly changeOutputIndex: number;
  readonly leases: readonly UtxoLease[];
}

export interface FinalizedPsbt {
  readonly signedPsbt: Uint8Array;
  readonly rawTx: Uint8Array;
}

export interface PsbtOps {
  /** lnd selects coins for `outputs`, adds change, and leases the inputs. */
  fundPsbt(input: {
    readonly outputs: Readonly<Record<string, bigint>>;
    readonly satPerVbyte: bigint;
    readonly minConfs: number;
  }): Promise<FundedPsbt>;
  /** Signs and finalizes every input lnd owns. Inputs lnd does not own must
   * already carry final witness data, or lnd refuses. */
  finalizePsbt(psbt: Uint8Array): Promise<FinalizedPsbt>;
  /** Broadcast. lnd reports refusal in-band (`publishError`); this throws it. */
  publishTransaction(rawTx: Uint8Array, label: string): Promise<void>;
  releaseLeases(leases: readonly UtxoLease[]): Promise<void>;
}

export class PublishRefusedError extends Error {
  constructor(readonly publishError: string) {
    super(`lnd refused to publish the transaction: ${publishError}`);
    this.name = 'PublishRefusedError';
  }
}

/** Raw txid hash bytes are little-endian; display order is reversed. */
function displayTxid(outpoint: walletKit.UtxoLease['outpoint']): string {
  if (outpoint === undefined) throw new Error('lnd returned a UTXO lease without an outpoint');
  if (outpoint.txidStr !== '') return outpoint.txidStr;
  return Buffer.from(outpoint.txidBytes).reverse().toString('hex');
}

/** The four WalletKit RPCs this module calls. The generated client satisfies
 * it (a UnaryCall is PromiseLike of its finished call). */
export interface WalletKitRpc {
  fundPsbt(input: walletKit.FundPsbtRequest): PromiseLike<{ readonly response: walletKit.FundPsbtResponse }>;
  finalizePsbt(input: walletKit.FinalizePsbtRequest): PromiseLike<{ readonly response: walletKit.FinalizePsbtResponse }>;
  publishTransaction(input: walletKit.Transaction): PromiseLike<{ readonly response: walletKit.PublishResponse }>;
  releaseOutput(input: walletKit.ReleaseOutputRequest): PromiseLike<{ readonly response: walletKit.ReleaseOutputResponse }>;
}

export function psbtOpsFromClient(client: WalletKitRpc): PsbtOps {
  return {
    fundPsbt: async ({ outputs, satPerVbyte, minConfs }) => {
      const { response } = await client.fundPsbt({
        template: { oneofKind: 'raw', raw: { inputs: [], outputs: { ...outputs } } },
        fees: { oneofKind: 'satPerVbyte', satPerVbyte },
        account: '',
        minConfs,
        spendUnconfirmed: false,
        changeType: 0,
        coinSelectionStrategy: 0,
        maxFeeRatio: 0,
        customLockId: new Uint8Array(),
        lockExpirationSeconds: 0n,
        inputReleaseAfterSpendConfs: 0,
      });
      return {
        psbt: response.fundedPsbt,
        changeOutputIndex: response.changeOutputIndex,
        leases: response.lockedUtxos.map((lease) => ({
          lockId: lease.id,
          txid: displayTxid(lease.outpoint),
          vout: lease.outpoint?.outputIndex ?? 0,
        })),
      };
    },
    finalizePsbt: async (psbt) => {
      const { response } = await client.finalizePsbt({ fundedPsbt: psbt, account: '' });
      return { signedPsbt: response.signedPsbt, rawTx: response.rawFinalTx };
    },
    publishTransaction: async (rawTx, label) => {
      const { response } = await client.publishTransaction({ txHex: rawTx, label });
      if (response.publishError !== '') throw new PublishRefusedError(response.publishError);
    },
    releaseLeases: async (leases) => {
      for (const lease of leases) {
        await client.releaseOutput({
          id: lease.lockId,
          outpoint: { txidBytes: new Uint8Array(), txidStr: lease.txid, outputIndex: lease.vout },
        });
      }
    },
  };
}

export async function createPsbtOps(options: LitdConnectionOptions): Promise<PsbtOps> {
  if (options.macaroonHex === undefined && options.macaroonPath === undefined) {
    throw new Error('WalletKit client requires a macaroon: set macaroonPath or macaroonHex');
  }
  const { walletKitClient: clients } = await import('@sovereign/litd-proto');
  return psbtOpsFromClient(new clients.WalletKitClient(await createLitdTransport(options)));
}
