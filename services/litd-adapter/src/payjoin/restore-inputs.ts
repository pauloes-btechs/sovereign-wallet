/**
 * A payjoin proposal carries the sender's inputs stripped of their signing
 * metadata (BIP 32 derivations, sighash type). lnd's FinalizePsbt still
 * signs such an input, but with no sighash type it writes 0x00, which is
 * invalid for segwit v0 and the broadcast is refused (measured on regtest,
 * LND v0.21.8-beta). As BIP 78 asks of senders, copy those fields back from
 * our own funded PSBT onto the matching inputs before lnd signs.
 */
import { Transaction } from '@scure/btc-signer';

const PARSE = { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true } as const;

const outpointKey = (txid: Uint8Array | undefined, index: number | undefined): string =>
  `${Buffer.from(txid ?? new Uint8Array()).toString('hex')}:${index ?? -1}`;

export interface RestoredProposal {
  readonly psbt: Uint8Array;
  /** Inputs in the proposal that are not ours: the receiver's contribution. */
  readonly receiverInputs: number;
}

export function restoreSenderInputs(fundedPsbt: Uint8Array, proposalPsbt: Uint8Array): RestoredProposal {
  const funded = Transaction.fromPSBT(fundedPsbt, PARSE);
  const proposal = Transaction.fromPSBT(proposalPsbt, PARSE);

  const ours = new Map<string, ReturnType<typeof funded.getInput>>();
  for (let i = 0; i < funded.inputsLength; i++) {
    const input = funded.getInput(i);
    ours.set(outpointKey(input.txid, input.index), input);
  }

  const seen = new Set<string>();
  let receiverInputs = 0;
  for (let i = 0; i < proposal.inputsLength; i++) {
    const input = proposal.getInput(i);
    const key = outpointKey(input.txid, input.index);
    const original = ours.get(key);
    if (original === undefined) {
      receiverInputs++;
      continue;
    }
    if (seen.has(key)) throw new Error('payjoin proposal repeats one of our inputs');
    seen.add(key);
    proposal.updateInput(
      i,
      {
        ...(original.sighashType !== undefined && input.sighashType === undefined ? { sighashType: original.sighashType } : {}),
        ...(original.bip32Derivation !== undefined && input.bip32Derivation === undefined ? { bip32Derivation: original.bip32Derivation } : {}),
        ...(original.tapBip32Derivation !== undefined && input.tapBip32Derivation === undefined
          ? { tapBip32Derivation: original.tapBip32Derivation }
          : {}),
        ...(original.tapInternalKey !== undefined && input.tapInternalKey === undefined ? { tapInternalKey: original.tapInternalKey } : {}),
      },
      // Metadata only: none of these fields is covered by a signature, so
      // the receiver's already-final input stays valid.
      true,
    );
  }
  if (seen.size !== ours.size) {
    throw new Error(`payjoin proposal dropped ${ours.size - seen.size} of our inputs`);
  }
  return { psbt: proposal.toPSBT(), receiverInputs };
}
