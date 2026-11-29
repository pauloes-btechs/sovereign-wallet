Captured on a local regtest network (btcd v0.27.0, LND v0.21.8-beta, payjoin-mailroom 0.1.3):

- `funded.psbt.hex`: lnd-alice's FundPsbt output for a 200,000 sat payment to lnd-bob (before signing).
- `proposal.psbt.hex`: the BIP 77 proposal lnd-bob returned for it, with bob's input finalized and alice's input stripped of its sighash type and BIP 32 derivation.
