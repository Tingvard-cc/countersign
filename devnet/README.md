# Devnet: test the tool on a local chain

A local test network built on the Sandbox ledger (`D:\Sandbox`, a Python emulator of the Conway ledger and the
credential-manager scripts). No Docker, no real chain, no real IPFS. Every key here is a throwaway test key.

## Set up (once, or again to start fresh)

```bash
SANDBOX_DIR=/d/Sandbox bash devnet/setup-credential-manager.sh
```

This creates a new Sandbox network in `devnet/state/` and, in `devnet/work/`:
- a credential-manager CC member ("Example Committee"): cold NFT, hot NFT, hot credential authorised;
- a voting group of three (child-7, child-8, child-9 from the Sandbox's example certificates), so 2 must sign;
- one vote cast with the CLI, so the hot NFT's last transaction carries both scripts, as on mainnet;
- a funded fee wallet for the tool (`feewallet.skey`);
- `devnet/settings.devnet.json` for the tool (people Voter 7, 8 and 9, password `devnet`).

## Single-key and native-script members

After the setup above, add two more members to the same devnet:

```bash
SANDBOX_DIR=/d/Sandbox bash devnet/setup-key-and-script.sh
```

`setup-timelock.sh` adds an "Example Timelock Member": its hot credential is a native script that needs 2 of 3 keys
and also only works between two slots (from shortly before setup until about three days after). It tests time locks,
and, because it has never voted when created, the setup page's "paste the native script" path.
Keys: `work/timelock-member/hot1.skey` … `hot3.skey`; the script is `work/timelock-member/hot-script.json`.

- `settings.devnet-key.json`: "Example Key Member", one hot key (`work/key-member/hot.skey`); people Key Holder and Writer.
- `settings.devnet-script.json`: "Example Script Member", hot credential = 2-of-3 native script
  (`work/script-member/hot1.skey` … `hot3.skey`); people Signer A, B and C.

Run one tool instance per member (its own `SETTINGS_FILE`, `DATA_DIR` and `PORT`); they share the devnet and the fee wallet.
Their holders sign body.json with plain cardano-cli:

```bash
cardano-cli conway transaction witness --tx-body-file body.json --signing-key-file devnet/work/script-member/hot1.skey --out-file a.witness
```

## Run

```bash
python -X utf8 -I devnet/koios.py                      # Koios-style API on http://127.0.0.1:3470
FEE_SKEY="$(python -c "import json;print(json.load(open('devnet/work/feewallet.skey'))['cborHex'])")" \
  SETTINGS_FILE=devnet/settings.devnet.json DATA_DIR=./devnet/work/data PORT=3462 node server.js
```

On the devnet, Upload All stores files in the Sandbox's local IPFS store (`devnet/state/node/ipfs`), never at Filebase or Pinata.

## Sign as a voter

Download body.json from the cast panel, then:

```bash
export PATH="/d/Sandbox/bin/posix:$PATH"
cd devnet/work
cc-sign -t body.json -k example-certificates/children/child-7/child-7.private -o child-7.witness   # pass phrase: child-7
```

Upload the `.witness` in the cast panel. Time on the devnet follows the wall clock (one epoch is one day);
`sandbox next-epoch` (with `CARDANO_NODE_SOCKET_PATH=devnet/state/node/node.socket`) moves it on.

## Testing failed submits

A file `devnet/state/node/submit-mode` changes how the next submit behaves (it applies once, then is removed):
- `drop`: the transaction goes through, but the answer is a timeout, as when a connection drops after the node accepted it.
- `refuse`: nothing is submitted and an error comes back.

Countersign should record a dropped answer as cast (it checks the chain), and after a refusal it should let you submit
again or rebuild without any risk of a second vote. `sandbox proposal create --type info --title "…"` makes fresh
actions to test with.
