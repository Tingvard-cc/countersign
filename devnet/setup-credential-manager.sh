#!/usr/bin/env bash
# Create a fresh Sandbox network with one credential-manager CC member, ready for the tool to vote with.
# Follows D:\Sandbox\docs\12-cm-init.md and 13-cm-authorize-and-vote.md, without the interactive prompts.
#
#   SANDBOX_DIR=/d/Sandbox bash devnet/setup-credential-manager.sh
#
# Writes devnet/work/ (keys, scripts, transactions) and devnet/settings.devnet.json (for the tool).
# All keys here are throwaway test keys for the Sandbox network only.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SANDBOX_DIR="${SANDBOX_DIR:-/d/Sandbox}"
export PATH="$SANDBOX_DIR/bin/posix:$PATH"
export CARDANO_NODE_SOCKET_PATH="$HERE/state/node/node.socket"
export CARDANO_NODE_NETWORK_ID=42
W="$HERE/work"

step() { printf '\n== %s\n' "$*"; }
ada_only() {   # first ada-only UTxO at the orchestrator address
  cardano-cli conway query utxo --address "$(cat orchestrator.addr)" --output-json --out-file _u.json
  python -X utf8 -c "import json;u=json.load(open('_u.json'));print(next(k for k,v in u.items() if list(v['value'])==['lovelace']))"
}
first_utxo() { python -X utf8 -c "import json,sys;print(next(iter(json.load(open(sys.argv[1])))))" "$1"; }
pkh() { orchestrator-cli extract-pub-key-hash "example-certificates/$1.cert"; }
sign_as() {    # sign_as <child> <body> <out>: cc-sign, answering the pass phrase and every prompt
  printf '%s\ny\ny\ny\ny\ny\ny\ny\ny\ny\n' "$1" | cc-sign -t "$2" -k "example-certificates/children/$1/$1.private" -o "$3" >/dev/null
}

step "Fresh network"
rm -rf "$HERE/state" "$W"; mkdir -p "$W"; cd "$W"
sandbox init >/dev/null
sandbox example-certificates --out-dir example-certificates >/dev/null

step "Orchestrator wallet (pays fees in this setup)"
cardano-cli conway address key-gen --verification-key-file orchestrator.vkey --signing-key-file orchestrator.skey
cardano-cli conway address build --payment-verification-key-file orchestrator.vkey --out-file orchestrator.addr
sandbox faucet --address "$(cat orchestrator.addr)" --ada 600000 >/dev/null

step "Cold NFT"
seed=$(ada_only)
orchestrator-cli init-cold --seed-input "$seed" --testnet --ca-cert example-certificates/ca-cert.pem \
  --membership-cert example-certificates/child-1.cert --membership-cert example-certificates/child-2.cert --membership-cert example-certificates/child-3.cert \
  --delegation-cert example-certificates/child-4.cert --delegation-cert example-certificates/child-5.cert --delegation-cert example-certificates/child-6.cert \
  -o init-cold >/dev/null
coldNft="$(cat init-cold/minting.plutus.hash).$(cat init-cold/nft-token-name)"
cardano-cli conway transaction build --change-address "$(cat orchestrator.addr)" --tx-in "$seed" --tx-in-collateral "$seed" \
  --tx-out "$(cat init-cold/nft.addr) + 5000000 + 1 $coldNft" --tx-out-inline-datum-file init-cold/nft.datum.json \
  --mint "1 $coldNft" --mint-script-file init-cold/minting.plutus --mint-redeemer-file init-cold/mint.redeemer.json \
  --out-file init-cold/body.json >/dev/null
cardano-cli conway transaction sign --signing-key-file orchestrator.skey --tx-body-file init-cold/body.json --out-file init-cold/tx.json
cardano-cli conway transaction submit --tx-file init-cold/tx.json

step "Elect the cold credential (genesis shortcut)"
sandbox committee nominate --cold-script-hash "$(cat init-cold/credential.plutus.hash)" --name "Example Committee" --direct

step "Hot NFT"
seed=$(ada_only)
orchestrator-cli init-hot --seed-input "$seed" --testnet --cold-nft-policy-id "$(cat init-cold/minting.plutus.hash)" \
  --cold-nft-token-name "$(cat init-cold/nft-token-name)" \
  --voting-cert example-certificates/child-7.cert --voting-cert example-certificates/child-8.cert --voting-cert example-certificates/child-9.cert \
  -o init-hot >/dev/null
hotNft="$(cat init-hot/minting.plutus.hash).$(cat init-hot/nft-token-name)"
cardano-cli conway transaction build --change-address "$(cat orchestrator.addr)" --tx-in "$seed" --tx-in-collateral "$seed" \
  --tx-out "$(cat init-hot/nft.addr) + 5000000 + 1 $hotNft" --tx-out-inline-datum-file init-hot/nft.datum.json \
  --mint "1 $hotNft" --mint-script-file init-hot/minting.plutus --mint-redeemer-file init-hot/mint.redeemer.json \
  --out-file init-hot/body.json >/dev/null
cardano-cli conway transaction sign --signing-key-file orchestrator.skey --tx-body-file init-hot/body.json --out-file init-hot/tx.json
cardano-cli conway transaction submit --tx-file init-hot/tx.json

step "Authorise the hot credential (delegation group, 2 of 3)"
cardano-cli conway query utxo --address "$(cat init-cold/nft.addr)" --output-json --out-file cold-nft.utxo
orchestrator-cli authorize -u cold-nft.utxo --cold-credential-script-file init-cold/credential.plutus \
  --hot-credential-script-file init-hot/credential.plutus --out-dir authorize >/dev/null
fee=$(ada_only)
cardano-cli conway transaction build --tx-in "$fee" --tx-in-collateral "$fee" \
  --tx-in "$(first_utxo cold-nft.utxo)" --tx-in-script-file init-cold/nft.plutus --tx-in-inline-datum-present \
  --tx-in-redeemer-file authorize/redeemer.json --tx-out "$(cat authorize/value)" --tx-out-inline-datum-file authorize/datum.json \
  --required-signer-hash "$(pkh child-4)" --required-signer-hash "$(pkh child-5)" \
  --certificate-file authorize/authorizeHot.cert --certificate-script-file init-cold/credential.plutus --certificate-redeemer-value '{}' \
  --change-address "$(cat orchestrator.addr)" --out-file authorize/body.json >/dev/null
sign_as child-4 authorize/body.json authorize/child-4.witness
sign_as child-5 authorize/body.json authorize/child-5.witness
cardano-cli conway transaction witness --tx-body-file authorize/body.json --signing-key-file orchestrator.skey --out-file authorize/orchestrator.witness
cardano-cli conway transaction assemble --tx-body-file authorize/body.json --witness-file authorize/child-4.witness \
  --witness-file authorize/child-5.witness --witness-file authorize/orchestrator.witness --out-file authorize/tx.json
cardano-cli conway transaction submit --tx-file authorize/tx.json
sandbox next-epoch 1 >/dev/null

step "First vote with the CLI (so the hot NFT's last transaction carries both scripts, as on mainnet)"
python -X utf8 "$HERE/first_vote_target.py" "$HERE/state/node/state.json" > ga.txt
read -r ga gaix < ga.txt
printf '{"body":{"summary":"Setup vote"}}' > first-rationale.jsonld
cid=$(sandbox ipfs add first-rationale.jsonld | grep -o 'ipfs://[A-Za-z0-9]*' | head -1)
hash=$(cardano-cli hash anchor-data --file-text first-rationale.jsonld)
cardano-cli conway query utxo --address "$(cat init-hot/nft.addr)" --output-json --out-file hot-nft.utxo
orchestrator-cli vote --utxo-file hot-nft.utxo --hot-credential-script-file init-hot/credential.plutus \
  --governance-action-tx-id "$ga" --governance-action-index "$gaix" --abstain --metadata-url "$cid" --metadata-hash "$hash" --out-dir vote >/dev/null
fee=$(ada_only)
cardano-cli conway transaction build --tx-in "$fee" --tx-in-collateral "$fee" \
  --tx-in "$(first_utxo hot-nft.utxo)" --tx-in-script-file init-hot/nft.plutus --tx-in-inline-datum-present \
  --tx-in-redeemer-file vote/redeemer.json --tx-out "$(cat vote/value)" --tx-out-inline-datum-file vote/datum.json \
  --required-signer-hash "$(pkh child-8)" --required-signer-hash "$(pkh child-9)" \
  --vote-file vote/vote --vote-script-file init-hot/credential.plutus --vote-redeemer-value '{}' \
  --change-address "$(cat orchestrator.addr)" --out-file vote/body.json >/dev/null
sign_as child-8 vote/body.json vote/child-8.witness
sign_as child-9 vote/body.json vote/child-9.witness
cardano-cli conway transaction witness --tx-body-file vote/body.json --signing-key-file orchestrator.skey --out-file vote/orchestrator.witness
cardano-cli conway transaction assemble --tx-body-file vote/body.json --witness-file vote/child-8.witness \
  --witness-file vote/child-9.witness --witness-file vote/orchestrator.witness --out-file vote/tx.json
cardano-cli conway transaction submit --tx-file vote/tx.json

step "The tool's fee wallet (throwaway devnet key; pays the vote fees)"
cardano-cli conway address key-gen --verification-key-file feewallet.vkey --signing-key-file feewallet.skey
cardano-cli conway address build --payment-verification-key-file feewallet.vkey --out-file feewallet.addr
sandbox faucet --address "$(cat feewallet.addr)" --ada 1000 >/dev/null

step "Settings for the tool"
python -X utf8 - "$W" "$HERE/settings.devnet.json" "$(pkh child-7)" "$(pkh child-8)" "$(pkh child-9)" <<'PY'
import json, sys
w, out, *keys = sys.argv[1:]
rd = lambda f: open(f"{w}/{f}").read().strip()
people = [{"id": "child-7", "name": "Voter 7", "admin": True}, {"id": "child-8", "name": "Voter 8"}, {"id": "child-9", "name": "Voter 9"}]
for p, k in zip(people, keys):
    p["keyHash"] = k
s = {"member": {"name": "Example Committee", "coldCredentialHex": rd("init-cold/credential.plutus.hash")},
     "network": "devnet", "koiosUrl": "http://127.0.0.1:3470/api/v1",
     "people": people, "defaultPassword": "devnet",
     "credential": {"type": "credential-manager", "hotNftAddress": rd("init-hot/nft.addr"),
                    "hotNftUnit": rd("init-hot/minting.plutus.hash") + rd("init-hot/nft-token-name")}}
json.dump(s, open(out, "w"), indent=2)
print(json.dumps(s, indent=2))
PY
echo; echo "Done. Start the chain API:  python devnet/koios.py   then run the tool with SETTINGS_FILE=devnet/settings.devnet.json"
