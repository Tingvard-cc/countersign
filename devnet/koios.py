"""A small Koios-compatible API over the Sandbox ledger (D:\\Sandbox), for testing the tool without a real chain.

Serves only the calls the tool makes, in the shapes Koios returns:
  GET  /api/v1/tip, /epoch_params, /committee_info, /committee_votes, /proposal_list
  POST /api/v1/address_utxos, /address_info, /utxo_info, /tx_cbor, /ogmios (evaluateTransaction), /submittx
plus a minimal explorer page (/explorer/transaction/<hash>) and a local IPFS store (/ipfs/<cid>, POST /ipfs/add).

    python -X utf8 -I devnet/koios.py [--sandbox D:/Sandbox] [--port 3470]

State: devnet/state (made by devnet/setup-credential-manager.sh). Listens on 127.0.0.1 only.
"""
import argparse
import glob
import json
import os
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
ap = argparse.ArgumentParser()
ap.add_argument("--sandbox", default=os.environ.get("SANDBOX_DIR", "D:/Sandbox"))
ap.add_argument("--state", default=os.path.join(HERE, "state", "node"))
ap.add_argument("--port", type=int, default=3470)
ARGS = ap.parse_args()
sys.path.insert(0, os.path.join(ARGS.sandbox, "src"))

from ccsim import ipfs  # noqa: E402
from ccsim.bech32 import encode as bech32_encode  # noqa: E402
from ccsim.common import CliError, address_bech32, native_script_hash, native_script_to_json  # noqa: E402
from ccsim.node import Node  # noqa: E402
from ccsim.plutus import data_from_bytes, to_json_detailed  # noqa: E402
from ccsim.scripts import evaluate_plutus, render_failure  # noqa: E402
from ccsim.tx import decode_tx  # noqa: E402

STATE = os.path.abspath(ARGS.state)
CBOR_DIR = os.path.join(STATE, "txcbor")
LOCK = threading.Lock()
PURPOSE = {0: "spend", 1: "mint", 2: "publish", 4: "vote"}
KOIOS_TYPE = {"UpdateCommittee": "NewCommittee"}


def node():
    """The ledger, synced to the wall clock (applies due epoch boundaries). Use as a context manager."""
    return Node(STATE)


def read_state():
    with LOCK, node() as n:
        n.sync()
        return n.s, n.tip()


def gov_action_bech32(txid_hex, ix):
    return bech32_encode("gov_action", bytes.fromhex(txid_hex) + bytes([ix]))


def cred_hex(cs):          # "scriptHash-ab.." / "keyHash-ab.." -> ("ab..", is_script)
    kind, h = cs.split("-", 1)
    return h, kind == "scriptHash"


def cc_hot_bech32(h, script):
    return bech32_encode("cc_hot", bytes([3 if script else 2]) + bytes.fromhex(h))


# ── transactions the tool may need back (/tx_cbor) ─────────────────────────────────────────────
def save_cbor(txid, data):
    os.makedirs(CBOR_DIR, exist_ok=True)
    with open(os.path.join(CBOR_DIR, txid + ".hex"), "w") as f:
        f.write(data.hex())


def find_cbor(txid):
    p = os.path.join(CBOR_DIR, txid + ".hex")
    if not os.path.exists(p):           # transactions submitted with the CLI by the setup script
        for f in glob.glob(os.path.join(HERE, "work", "**", "tx.json"), recursive=True):
            try:
                data = bytes.fromhex(json.load(open(f, encoding="utf-8"))["cborHex"])
                t = decode_tx(data)
                save_cbor(t.txid().hex(), data)
            except Exception:
                continue
    return open(p).read().strip() if os.path.exists(p) else None


def known_txs():
    """Every transaction the devnet knows the bytes of: {txid: Tx}. (Submitted here, or by the setup scripts.)"""
    find_cbor("")                                  # picks up the setup scripts' transaction files
    for f in glob.glob(os.path.join(HERE, "work", "**", "*.tx"), recursive=True) + glob.glob(os.path.join(HERE, "work", "**", "tx.json"), recursive=True):
        try:
            data = bytes.fromhex(json.load(open(f, encoding="utf-8"))["cborHex"])
            save_cbor(decode_tx(data).txid().hex(), data)
        except Exception:
            continue
    out = {}
    for f in glob.glob(os.path.join(CBOR_DIR, "*.hex")):
        try:
            out[os.path.basename(f)[:-4]] = decode_tx(bytes.fromhex(open(f).read().strip()))
        except Exception:
            continue
    return out


# ── responses ──────────────────────────────────────────────────────────────────────────────────
def utxo_row(ref, e, extended=True):
    h, ix = ref.split("#")
    row = {"tx_hash": h, "tx_index": int(ix), "address": e["address"], "value": str(e["value"]),
           "datum_hash": None, "inline_datum": None, "reference_script": None, "is_spent": False,
           "asset_list": [{"policy_id": p, "asset_name": n, "quantity": str(q), "decimals": 0}
                          for p, ns in e.get("assets", {}).items() for n, q in ns.items()]}
    if e.get("datum"):
        row["inline_datum"] = {"bytes": e["datum"], "value": to_json_detailed(data_from_bytes(bytes.fromhex(e["datum"])))}
    return row


def proposal_row(p, s):
    a = p["actionId"]
    pp = p["proposalProcedure"]
    meta = None
    cid = ipfs.cid_from_url(pp["anchor"]["url"])
    if cid:
        try:
            meta = json.loads(ipfs.get(STATE, cid) or b"null")
        except Exception:
            meta = None
    if meta is None:
        meta = {"body": {"title": (p.get("_meta") or {}).get("title", "")}}
    tag = pp["govAction"]["tag"]
    return {"proposal_id": gov_action_bech32(a["txId"], a["govActionIx"]), "proposal_tx_hash": a["txId"],
            "proposal_index": a["govActionIx"], "proposal_type": KOIOS_TYPE.get(tag, tag),
            "proposed_epoch": int(p["proposedIn"]), "expiration": int(p["expiresAfter"]),
            "ratified_epoch": None, "enacted_epoch": None, "dropped_epoch": None, "expired_epoch": None,
            "meta_url": pp["anchor"]["url"], "meta_hash": pp["anchor"]["dataHash"], "meta_json": meta}


def select(rows, qs):
    cols = qs.get("select", [""])[0]
    if not cols:
        return rows
    keep = cols.split(",")
    return [{k: r.get(k) for k in keep} for r in rows]


def get(path, qs):
    s, tip = read_state()
    if path == "/tip":
        return select([{"hash": tip.get("hash"), "epoch_no": s["epoch"], "abs_slot": s["slot"],
                        "epoch_slot": s["slot"] % s["epoch_length"], "block_no": tip.get("block"),
                        "block_time": int(s["system_start"] + s["slot"] * s["slot_length"])}], qs)
    if path == "/epoch_params":
        pp = s["pparams"]
        return [{"epoch_no": s["epoch"], "min_fee_a": pp["txFeePerByte"], "min_fee_b": pp["txFeeFixed"],
                 "price_mem": pp["executionUnitPrices"]["priceMemory"], "price_step": pp["executionUnitPrices"]["priceSteps"],
                 "collateral_percent": pp["collateralPercentage"], "coins_per_utxo_size": str(pp["utxoCostPerByte"]),
                 "max_tx_size": pp["maxTxSize"], "cost_models": pp["costModels"]}]
    if path == "/committee_info":
        members = []
        for cs, exp in s["committee"]["members"].items():
            ch, cscript = cred_hex(cs)
            st = s["committee_state"].get(cs, {})
            hh, hscript = cred_hex(st["hot"]) if st.get("hot") else (None, False)
            members.append({"cc_cold_hex": ch, "cc_cold_has_script": cscript, "cc_hot_hex": hh, "cc_hot_has_script": hscript,
                            "status": st.get("tag", "not_authorized"), "expiration_epoch": exp})
        return [{"proposal_id": None, "quorum_numerator": 2, "quorum_denominator": 3, "members": members}]
    if path == "/committee_votes":
        want = qs.get("_cc_hot_id", [""])[0]
        out = []
        by_vote = {}                                # (voter hash, gov action) -> the last transaction that cast it
        for txid, t in sorted(known_txs().items(), key=lambda kv: next((r["slot"] for r in s["txs"] if r["txid"] == kv[0]), 0)):
            for voter, acts in t.votes().items():
                for gaid in acts:
                    by_vote[(bytes(voter[1]).hex(), bytes(gaid[0]).hex(), gaid[1])] = txid
        for p in s["proposals"]:
            for key, vote in p.get("committeeVotes", {}).items():
                h, script = cred_hex(key)
                if cc_hot_bech32(h, script) == want:
                    a = p["actionId"]
                    out.append({"proposal_id": gov_action_bech32(a["txId"], a["govActionIx"]), "proposal_tx_hash": a["txId"],
                                "proposal_index": a["govActionIx"], "vote": vote.replace("Vote", ""),
                                "vote_tx_hash": by_vote.get((h, a["txId"], a["govActionIx"]))})
        if qs.get("order", [""])[0] == "block_time.desc":     # newest vote first, as Koios would
            slot = {r["txid"]: r["slot"] for r in s["txs"]}
            out.sort(key=lambda v: slot.get(v["vote_tx_hash"], -1), reverse=True)
        if qs.get("limit"):
            out = out[:int(qs["limit"][0])]
        return out
    if path == "/proposal_list":
        return select([proposal_row(p, s) for p in s["proposals"]], qs)
    raise KeyError(path)


def post(path, body, raw):
    if path == "/submittx":
        # Test switch: a file state/node/submit-mode holding "drop" (the transaction goes through, the answer is lost)
        # or "refuse" (nothing is submitted). It applies to the next submit only.
        flag = os.path.join(STATE, "submit-mode")
        mode = open(flag).read().strip() if os.path.exists(flag) else ""
        if mode:
            os.remove(flag)
        if mode == "refuse":
            return 500, json.dumps({"error": "refused (devnet test switch)"})
        t = decode_tx(raw)
        from ccsim.ledger import submit
        with LOCK, node() as n:
            n.sync()
            txid = submit(n, t, raw)
        save_cbor(txid, raw)
        if mode == "drop":
            return 504, json.dumps({"error": "gateway timeout (devnet test switch; the transaction was submitted)"})
        return 202, json.dumps(txid)
    if path == "/ogmios":
        if body.get("method") != "evaluateTransaction":
            return 400, json.dumps({"error": {"message": "only evaluateTransaction is supported"}})
        t = decode_tx(bytes.fromhex(body["params"]["transaction"]["cbor"]))
        s, _ = read_state()
        res = evaluate_plutus(t, lambda ref: s["utxo"].get(f"{bytes(ref[0]).hex()}#{ref[1]}"))
        fails = [r for r in res if not r["ok"]]
        if fails:
            return 200, json.dumps({"jsonrpc": "2.0", "method": "evaluateTransaction",
                                    "error": {"code": 3010, "message": "Some scripts of the transactions terminated with error(s).",
                                              "data": [render_failure(r) for r in fails]}})
        return 200, json.dumps({"jsonrpc": "2.0", "method": "evaluateTransaction",
                                "result": [{"validator": {"purpose": PURPOSE.get(r["tag"], str(r["tag"])), "index": r["index"]},
                                            "budget": {"memory": r["units"][0], "cpu": r["units"][1]}} for r in res]})
    s, _ = read_state()
    if path == "/address_utxos":
        want = set(body.get("_addresses", []))
        return 200, json.dumps([utxo_row(k, e) for k, e in s["utxo"].items() if e["address"] in want])
    if path == "/address_info":
        out = []
        for a in body.get("_addresses", []):
            us = [(k, e) for k, e in s["utxo"].items() if e["address"] == a]
            out.append({"address": a, "balance": str(sum(e["value"] for _, e in us)), "utxo_set": [utxo_row(k, e) for k, e in us]})
        return 200, json.dumps(out)
    if path == "/utxo_info":
        return 200, json.dumps([utxo_row(r, s["utxo"][r]) for r in body.get("_utxo_refs", []) if r in s["utxo"]])
    if path == "/script_info":
        want = set(body.get("_script_hashes", []))
        found = {}
        for t in known_txs().values():
            for sc in t.wits.get(1, []) or []:
                h = native_script_hash(sc).hex()
                if h in want:
                    found[h] = {"script_hash": h, "type": "timelock", "value": native_script_to_json(sc), "bytes": None}
            for ps in t.plutus_scripts():
                h = ps.hash.hex()
                if h in want:
                    found[h] = {"script_hash": h, "type": f"plutusV{ps.version}", "value": None, "bytes": ps.bytes.hex()}
        return 200, json.dumps(list(found.values()))
    if path == "/tx_status":                         # on-chain = recorded by the ledger; num_confirmations null otherwise. This ledger never undoes a block, so ten at once
        tip_slot = max((r["slot"] for r in s["txs"]), default=0)
        out = []
        for h in body.get("_tx_hashes", []):
            rec = next((t for t in s["txs"] if t["txid"] == h), None)
            out.append({"tx_hash": h, "num_confirmations": None if rec is None else 10 + tip_slot - rec["slot"]})
        return 200, json.dumps(out)
    if path == "/tx_info":
        txs = known_txs()
        out = []
        for h in body.get("_tx_hashes", []):
            t = txs.get(h)
            if not t:
                continue
            outs = []
            for i, (addr, coin, assets, datum) in enumerate(t.outputs()):
                outs.append({"tx_index": i, "payment_addr": {"bech32": address_bech32(addr)}, "value": str(coin),
                             "asset_list": [{"policy_id": bytes(p).hex(), "asset_name": bytes(n).hex(), "quantity": str(q)}
                                            for p, ns in assets.items() for n, q in ns.items()],
                             "inline_datum": None if datum is None else {"bytes": bytes(datum).hex(), "value": None}})
            out.append({"tx_hash": h, "outputs": outs})
        return 200, json.dumps(out)
    if path == "/tx_cbor":
        return 200, json.dumps([{"tx_hash": h, "cbor": c} for h in body.get("_tx_hashes", []) if (c := find_cbor(h))])
    raise KeyError(path)


def explorer(txid):
    s, _ = read_state()
    rec = next((t for t in s["txs"] if t["txid"] == txid), None)
    if not rec:
        return f"<h1>Devnet</h1><p>Transaction {txid} not found.</p>"
    rows = "".join(f"<tr><th>{k}</th><td>{v}</td></tr>" for k, v in rec.items())
    return f"<!doctype html><title>Devnet transaction</title><h1>Devnet transaction</h1><table>{rows}</table>"


class H(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json"):
        b = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _route(self, method):
        u = urlparse(self.path)
        try:
            if u.path.startswith("/explorer/transaction/"):
                return self._send(200, explorer(u.path.rsplit("/", 1)[1]), "text/html; charset=utf-8")
            if u.path.startswith("/ipfs/") and method == "GET":
                data = ipfs.get(STATE, u.path[len("/ipfs/"):].strip("/"))
                return self._send(200, data, "application/octet-stream") if data is not None else self._send(404, "not found", "text/plain")
            if u.path == "/ipfs/add" and method == "POST":
                raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                return self._send(200, json.dumps({"cid": ipfs.add(STATE, raw)}))
            if not u.path.startswith("/api/v1/"):
                return self._send(404, "not found", "text/plain")
            path = u.path[len("/api/v1"):]
            if method == "GET":
                return self._send(200, json.dumps(get(path, parse_qs(u.query))))
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            body = json.loads(raw or b"{}") if "json" in (self.headers.get("Content-Type") or "") else {}
            code, out = post(path, body, raw)
            return self._send(code, out)
        except KeyError as e:
            return self._send(404, json.dumps({"error": f"not served by the devnet: {e}"}))
        except CliError as e:
            return self._send(400, json.dumps({"error": str(e)}))
        except Exception as e:
            traceback.print_exc()
            return self._send(500, json.dumps({"error": f"{type(e).__name__}: {e}"}))

    def do_GET(self):
        self._route("GET")

    def do_POST(self):
        self._route("POST")

    def log_message(self, fmt, *a):
        sys.stderr.write("devnet " + (fmt % a) + "\n")


if __name__ == "__main__":
    if not os.path.exists(os.path.join(STATE, "state.json")):
        sys.exit(f"No Sandbox state at {STATE}. Run devnet/setup-credential-manager.sh first.")
    print(f"Devnet Koios API on http://127.0.0.1:{ARGS.port}/api/v1  (state: {STATE})", flush=True)
    ThreadingHTTPServer(("127.0.0.1", ARGS.port), H).serve_forever()
