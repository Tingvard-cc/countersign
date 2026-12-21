"""Print "<txId> <index>" of an open proposal the committee can vote on (an Info action if there is one)."""
import json, sys
s = json.load(open(sys.argv[1], encoding="utf-8"))
ps = [p for p in s["proposals"] if p["proposalProcedure"]["govAction"]["tag"] not in ("NoConfidence", "UpdateCommittee")]
ps.sort(key=lambda p: p["proposalProcedure"]["govAction"]["tag"] != "InfoAction")
print(ps[0]["actionId"]["txId"], ps[0]["actionId"]["govActionIx"])
