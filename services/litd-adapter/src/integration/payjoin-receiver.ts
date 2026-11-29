/**
 * A BIP 77 payjoin RECEIVER for tests only: the payjoin SDK's receiver
 * state machine driving an LND node (the wallet itself only sends).
 *
 * lnd cannot finalize a proposal whose sender inputs are unsigned, and its
 * SignPsbt only signs inputs that carry BIP 32 derivation info, which the
 * SDK's InputPair does not add. So this attaches the node's own key path
 * (from ListAddresses), signs with SignPsbt, and finalizes the receiver's
 * input with @scure/btc-signer.
 */
import { Transaction, bip32Path } from '@scure/btc-signer';
import { payjoin, uniffiInitAsync } from 'payjoin';

import type { walletKitClient } from '@sovereign/litd-proto';
import { segwitAddressDecode } from '@sovereign/wallet-core';

const PARSE = { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true } as const;
const SIGHASH_ALL = 1;

class MemoryReceiverLog implements payjoin.JsonReceiverSessionPersister {
  private readonly events: string[] = [];
  save(event: string): void {
    this.events.push(event);
  }
  load(): string[] {
    return this.events;
  }
  close(): void {}
}

function scriptHex(address: string): string {
  const decoded = segwitAddressDecode(address, ['bcrt']);
  if (decoded === null) throw new Error(`not a regtest segwit address: ${address}`);
  const version = decoded.witnessVersion === 0 ? 0 : 0x50 + decoded.witnessVersion;
  return Buffer.concat([Buffer.from([version, decoded.program.length]), Buffer.from(decoded.program)]).toString('hex');
}

async function relayPost(req: payjoin.Request): Promise<ArrayBuffer> {
  const res = await fetch(req.url, { method: 'POST', headers: { 'Content-Type': req.contentType }, body: new Uint8Array(req.body) });
  if (!res.ok) throw new Error(`relay answered HTTP ${res.status}`);
  return res.arrayBuffer();
}

export interface TestReceiver {
  readonly bip21: string;
  /** Wait for the sender's original, contribute one input, sign, and reply. */
  answer(): Promise<{ readonly contributed: string }>;
}

export async function startTestReceiver(input: {
  readonly walletKit: walletKitClient.WalletKitClient;
  readonly address: string;
  readonly amountSat: bigint;
  readonly directoryUrl: string;
  readonly relayUrl: string;
}): Promise<TestReceiver> {
  await uniffiInitAsync();
  const keysRes = await fetch(`${input.directoryUrl}/.well-known/ohttp-gateway`, { headers: { Accept: 'application/ohttp-keys' } });
  const keyBytes = new Uint8Array(await keysRes.arrayBuffer());
  const keys = payjoin.OhttpKeys.decode(keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength));
  const log = new MemoryReceiverLog();
  const session = new payjoin.ReceiverBuilder(input.address, input.directoryUrl, keys).withAmount(input.amountSat).build().save(log);
  const ownScript = scriptHex(input.address);

  const original = async (): Promise<payjoin.UncheckedOriginalPayloadLike> => {
    for (let i = 0; i < 120; i++) {
      const { request, clientResponse } = session.createPollRequest(input.relayUrl);
      const outcome = session.processResponse(await relayPost(request), clientResponse).save(log);
      if (payjoin.InitializedTransitionOutcome.Progress.instanceOf(outcome)) return outcome.inner.inner;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('the sender never posted an original PSBT');
  };

  return {
    bip21: session.pjUri().asString(),
    answer: async () => {
      const proposal = (await original())
        .checkBroadcastSuitability(undefined, { callback: () => true })
        .save(log)
        .checkInputsNotOwned({ callback: () => false })
        .save(log)
        .checkNoInputsSeenBefore({ callback: () => false })
        .save(log)
        .identifyReceiverOutputs({ callback: (script: ArrayBuffer) => Buffer.from(script).toString('hex') === ownScript })
        .save(log)
        .commitOutputs()
        .save(log);

      const { utxos } = await input.walletKit.listUnspent({ minConfs: 1, maxConfs: 999_999, account: '', unconfirmedOnly: false }).response;
      const utxo = utxos.find((u) => u.pkScript.startsWith('0014'));
      if (utxo === undefined || utxo.outpoint === undefined) throw new Error('receiver has no confirmed p2wkh UTXO to contribute');
      const outpoint = utxo.outpoint;
      const txOut = payjoin.TxOut.create({ valueSat: utxo.amountSat, scriptPubkey: new Uint8Array(Buffer.from(utxo.pkScript, 'hex')).buffer });
      const pair = payjoin.InputPair.newP2wpkh(txOut, payjoin.OutPoint.create({ txid: outpoint.txidStr, vout: outpoint.outputIndex }));
      const provisional = proposal.contributeInputs([pair]).commitInputs().save(log).applyFeeRange(1n, 10n).save(log);

      const accounts = (await input.walletKit.listAddresses({ accountName: '', showCustomAccounts: false }).response).accountWithAddresses;
      const key = accounts.flatMap((a) => a.addresses).find((a) => a.address === utxo.address);
      if (key === undefined) throw new Error(`receiver cannot find the key for ${utxo.address}`);

      const unsigned = Transaction.fromPSBT(Buffer.from(provisional.psbtToSign(), 'base64'), PARSE);
      let index = -1;
      for (let i = 0; i < unsigned.inputsLength; i++) {
        const candidate = unsigned.getInput(i);
        if (Buffer.from(candidate.txid ?? new Uint8Array()).toString('hex') === outpoint.txidStr && candidate.index === outpoint.outputIndex) index = i;
      }
      if (index < 0) throw new Error('contributed input missing from the proposal');
      unsigned.updateInput(index, { bip32Derivation: [[key.publicKey, { fingerprint: 0, path: bip32Path(key.derivationPath) }]], sighashType: SIGHASH_ALL });

      const signed = await input.walletKit.signPsbt({ fundedPsbt: unsigned.toPSBT() }).response;
      const finished = Transaction.fromPSBT(signed.signedPsbt, PARSE);
      for (const i of signed.signedInputs) finished.finalizeIdx(i);

      const reply = provisional.finalizeSignedProposal(Buffer.from(finished.toPSBT()).toString('base64')).save(log);
      const { request, clientResponse } = reply.createPostRequest(input.relayUrl);
      reply.processResponse(await relayPost(request), clientResponse).save(log);
      return { contributed: `${outpoint.txidStr}:${outpoint.outputIndex}` };
    },
  };
}
