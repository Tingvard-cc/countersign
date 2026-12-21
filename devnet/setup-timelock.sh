#!/usr/bin/env bash
# A third test member: hot credential = all of [ 2 of 3 keys, after <a slot in the past>, before <tip + 3 days> ].
# Tests time-locked native scripts. Run after setup-credential-manager.sh. Writes work/timelock-member/ and
# settings.devnet-timelock.json. Throwaway keys for the Sandbox network only.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
export PATH="${SANDBOX_DIR:-/d/Sandbox}/bin/posix:$PATH"
export CARDANO_NODE_SOCKET_PATH="$HERE/state/node/node.socket" CARDANO_NODE_NETWORK_ID=42
W="$HERE/work"; D="$W/timelock-member"
rm -rf "$D"; mkdir -p "$D"; cd "$D"
cardano-cli conway governance committee key-gen-cold --cold-verification-key-file cold.vkey --cold-signing-key-file cold.skey
sandbox committee nominate --cold-verification-key-file cold.vkey --name "Example Timelock Member" --direct >/dev/null
for i in 1 2 3; do cardano-cli conway governance committee key-gen-hot --verification-key-file hot$i.vkey --signing-key-file hot$i.skey; done
tip=$(cardano-cli conway query tip | python -X utf8 -c "import json,sys;print(json.load(sys.stdin)['slot'])")
after=$((tip - 1000)); before=$((tip + 259200))
k() { cardano-cli conway governance committee key-hash --verification-key-file hot$1.vkey; }
cat > hot-script.json <<JSON
{"type":"all","scripts":[
 {"type":"atLeast","required":2,"scripts":[{"type":"sig","keyHash":"$(k 1)"},{"type":"sig","keyHash":"$(k 2)"},{"type":"sig","keyHash":"$(k 3)"}]},
 {"type":"after","slot":$after},{"type":"before","slot":$before}]}
JSON
cardano-cli conway governance committee create-hot-key-authorization-certificate --cold-verification-key-file cold.vkey --hot-script-file hot-script.json --out-file auth.cert
cardano-cli conway query utxo --address "$(cat "$W/orchestrator.addr")" --output-json --out-file _u.json
fee=$(python -X utf8 -c "import json;u=json.load(open('_u.json'));print(next(k for k,v in u.items() if list(v['value'])==['lovelace']))")
cardano-cli conway transaction build --tx-in "$fee" --change-address "$(cat "$W/orchestrator.addr")" --certificate-file auth.cert --witness-override 2 --out-file auth.txbody >/dev/null
cardano-cli conway transaction sign --tx-body-file auth.txbody --signing-key-file cold.skey --signing-key-file "$W/orchestrator.skey" --out-file auth.tx
cardano-cli conway transaction submit --tx-file auth.tx
cardano-cli conway governance committee key-hash --verification-key-file cold.vkey > cold.hash
echo "tip $tip, script valid after $after and before $before"
