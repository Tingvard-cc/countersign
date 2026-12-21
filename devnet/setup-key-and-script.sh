#!/usr/bin/env bash
# Add two more CC members to the devnet made by setup-credential-manager.sh (run that first):
#   - a single-key member: one hot key;
#   - a native-script member: hot credential = "2 of 3" native script.
# Both get their cold credential elected directly and their hot credential authorised with a cold-key signature.
# Writes devnet/work/key-member/, devnet/work/script-member/, settings.devnet-key.json and settings.devnet-script.json.
# All keys are throwaway test keys for the Sandbox network only.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SANDBOX_DIR="${SANDBOX_DIR:-/d/Sandbox}"
export PATH="$SANDBOX_DIR/bin/posix:$PATH"
export CARDANO_NODE_SOCKET_PATH="$HERE/state/node/node.socket"
export CARDANO_NODE_NETWORK_ID=42
W="$HERE/work"
[ -f "$W/orchestrator.addr" ] || { echo "Run devnet/setup-credential-manager.sh first."; exit 1; }

step() { printf '\n== %s\n' "$*"; }
ada_only() {
  cardano-cli conway query utxo --address "$(cat "$W/orchestrator.addr")" --output-json --out-file _u.json
  python -X utf8 -c "import json;u=json.load(open('_u.json'));print(next(k for k,v in u.items() if list(v['value'])==['lovelace']))"
}
cold_member() {   # cold_member <dir> <name>: cold key, elected directly
  mkdir -p "$1"; cd "$1"
  cardano-cli conway governance committee key-gen-cold --cold-verification-key-file cold.vkey --cold-signing-key-file cold.skey
  sandbox committee nominate --cold-verification-key-file cold.vkey --name "$2" --direct
}
authorize() {     # authorize <hot option...>: certificate signed by the cold key, fee from the orchestrator
  cardano-cli conway governance committee create-hot-key-authorization-certificate \
    --cold-verification-key-file cold.vkey "$@" --out-file auth.cert
  local fee; fee=$(ada_only)
  cardano-cli conway transaction build --tx-in "$fee" --change-address "$(cat "$W/orchestrator.addr")" \
    --certificate-file auth.cert --witness-override 2 --out-file auth.txbody >/dev/null
  cardano-cli conway transaction sign --tx-body-file auth.txbody --signing-key-file cold.skey \
    --signing-key-file "$W/orchestrator.skey" --out-file auth.tx
  cardano-cli conway transaction submit --tx-file auth.tx
}
settings() {      # settings <out> <member name> <credential json> <people json>
  python -X utf8 - "$@" <<'PY'
import json, sys
out, name, cred, people = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), json.loads(sys.argv[4])
cold = open("cold.hash").read().strip()
s = {"member": {"name": name, "coldCredentialHex": cold}, "network": "devnet", "koiosUrl": "http://127.0.0.1:3470/api/v1",
     "people": people, "defaultPassword": "devnet", "credential": cred}
json.dump(s, open(out, "w"), indent=2)
print(f"wrote {out}")
PY
}

step "Single-key member"
rm -rf "$W/key-member" "$W/script-member"
cold_member "$W/key-member" "Example Key Member"
cardano-cli conway governance committee key-hash --verification-key-file cold.vkey > cold.hash
cardano-cli conway governance committee key-gen-hot --verification-key-file hot.vkey --signing-key-file hot.skey
authorize --hot-verification-key-file hot.vkey
hot=$(cardano-cli conway governance committee key-hash --verification-key-file hot.vkey)
settings "$HERE/settings.devnet-key.json" "Example Key Member" '{"type":"single-key"}' \
  "[{\"id\":\"holder\",\"name\":\"Key Holder\",\"admin\":true,\"keyHash\":\"$hot\"},{\"id\":\"writer\",\"name\":\"Writer\"}]"

step "Native-script member (2 of 3)"
cold_member "$W/script-member" "Example Script Member"
cardano-cli conway governance committee key-hash --verification-key-file cold.vkey > cold.hash
for i in 1 2 3; do
  cardano-cli conway governance committee key-gen-hot --verification-key-file "hot$i.vkey" --signing-key-file "hot$i.skey"
done
k1=$(cardano-cli conway governance committee key-hash --verification-key-file hot1.vkey)
k2=$(cardano-cli conway governance committee key-hash --verification-key-file hot2.vkey)
k3=$(cardano-cli conway governance committee key-hash --verification-key-file hot3.vkey)
script="{\"type\":\"atLeast\",\"required\":2,\"scripts\":[{\"type\":\"sig\",\"keyHash\":\"$k1\"},{\"type\":\"sig\",\"keyHash\":\"$k2\"},{\"type\":\"sig\",\"keyHash\":\"$k3\"}]}"
printf '%s\n' "$script" > hot-script.json
authorize --hot-script-file hot-script.json
settings "$HERE/settings.devnet-script.json" "Example Script Member" "{\"type\":\"native-script\",\"script\":$script}" \
  "[{\"id\":\"signer-a\",\"name\":\"Signer A\",\"admin\":true,\"keyHash\":\"$k1\"},{\"id\":\"signer-b\",\"name\":\"Signer B\",\"keyHash\":\"$k2\"},{\"id\":\"signer-c\",\"name\":\"Signer C\",\"keyHash\":\"$k3\"}]"

echo; echo "Done. Run the tool with SETTINGS_FILE=devnet/settings.devnet-key.json or devnet/settings.devnet-script.json."
