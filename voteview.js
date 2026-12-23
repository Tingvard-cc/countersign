// Reads body.json, the vote transaction that the workspace makes, and says what it does. For the offline signing page:
// the people who sign see the votes from the transaction itself, not from the website that made it.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./offline.js")); else root.VoteView = factory(root.Offline);
})(typeof self !== "undefined" ? self : this, function (C) {
  "use strict";
  const { hex, unhex, dec, get, untag, blake2b, concat } = C, WORD = ["No (Unconstitutional)", "Yes (Constitutional)", "Abstain"], KIND = ["unconstitutional", "constitutional", "abstain"],
        TALLY = ["constitutional", "unconstitutional", "abstain", "didNotVote", "againstVote"];
  const MAX_FEE = 2000000n;
  /** Returns null if the text is another kind of file. */
  function read(text) {
    const f = C.readFile(text);                                          // throws if another program could read it differently
    if (!f || typeof f.cborHex !== "string" || !/^(Unwitnessed |Witnessed )?Tx /.test(String(f.type))) return null;
    if (Object.keys(f).sort().join() !== "cborHex,description,type") throw new Error("Don't sign this. The file has parts that don't belong in it.");
    if (!/^([0-9a-f]{2})+$/i.test(f.cborHex)) throw new Error("This file is damaged.");
    return f.cborHex.toLowerCase();
  }
  const actionId = (txId, index) => { const b = []; let n = index; do { b.unshift(n & 255); n >>= 8; } while (n); return C.bech32("gov_action", concat([unhex(txId), Uint8Array.from(b)])); };
  /** Refuses anything but votes by one voter, a fee, and what a credential manager group needs for voting. */
  function explain(cborHex) {
    const no = why => { throw new Error(`Don't sign this. It does something this page can't account for (${why}).`); };
    let r;
    try {
      const bytes = unhex(cborHex), tx = dec(bytes), body = tx.value[0];
      if (tx.end !== bytes.length || tx.major !== 4 || tx.value.length !== 4 || body.major !== 5 || tx.value[2].value !== 21 || tx.value[3].value !== 22) no("unknown form");
      if (!get(body, 19)) { r = null; throw new Error("Don't sign this. It isn't a vote."); }
      const keys = body.value.map(([k]) => k.major === 0 ? Number(k.value) : "x"), group = keys.includes(11);
      if (new Set(keys).size !== keys.length || keys.some(k => !(group ? [0, 1, 2, 3, 11, 13, 14, 16, 17, 19] : [0, 1, 2, 3, 8, 19]).includes(k)) || [0, 1, 2, 3, 19].some(k => !keys.includes(k))) no("unexpected parts");
      const uint = (x, max) => { if (x.major !== 0 || x.value > max) no("unknown form"); return Number(x.value); }, bytes32 = (x, n) => { if (x.major !== 2 || x.value.length !== n) no("unknown form"); return hex(x.value); };
      const num = k => { const x = get(body, k); if (x.major !== 0) no("unknown form"); return x.value; };
      const parts = o => o.major === 5 ? [get(o, 0), get(o, 1), get(o, 2), o.value.length] : [o.value[0], o.value[1], null, o.value.length];
      const outs = get(body, 1).value.map(parts), wallet = o => o[0].value[0] < 0x80 && !((o[0].value[0] >> 4) & 1) && o[1].major === 0 && o[3] === 2;
      if (outs.length !== (group ? 2 : 1) || !wallet(outs[outs.length - 1])) no("unexpected output");
      if (num(2) > MAX_FEE || (group && num(17) > 2n * MAX_FEE)) no("the fee is far too high");
      const voters = get(body, 19).value; if (voters.length !== 1) no("more than one voter");
      const [voter, list] = voters[0]; if (voter.major !== 4 || voter.value.length !== 2 || voter.value[0].major !== 0 || voter.value[0].value > 1n) no("the voter isn't a committee member");
      const kind = Number(voter.value[0].value), voterHash = bytes32(voter.value[1], 28);
      const back = outs[outs.length - 1], mainnet = (back[0].value[0] & 15) === 1;
      // 1 is mainnet, 0 is a test network. Anything else, or a mix, isn't a network this page knows.
      if ([...outs, ...(get(body, 16) ? [parts(get(body, 16))] : [])].some(o => (o[0].value[0] & 15) !== (mainnet ? 1 : 0))) no("its addresses don't belong to one known network");
      let people = null, standIn = false;
      if (group) {                                                       // the group's token goes back to its script, with the list of voters
        if (!keys.includes(14) || !keys.includes(13) || !keys.includes(16) || !wallet(parts(get(body, 16)))) no("unexpected parts");
        const [at, amount, datum, size] = outs[0]; if (!((at.value[0] >> 4) & 1) || size !== 3 || !datum || Number(datum.value[0].value) !== 1) no("unexpected output");
        // It must be this voter's own voting token. Otherwise something else is being moved, such as the token behind the seat.
        const assets = amount.major === 4 && amount.value.length === 2 ? amount.value[1].value : [], [policy, names] = assets.length === 1 ? assets[0] : [], one = names && names.value.length === 1 ? names.value[0] : null;
        if (!one || one[1].major !== 0 || one[1].value !== 1n || kind !== 1) no("it doesn't return exactly one voting token");
        const own = hex(policy.value) === C.HOT_POLICY && C.hotCredentialOf(hex(one[0].value)) === voterHash;
        if (!own) { if (mainnet || (at.value[0] & 15) === 1) no("the token it moves isn't the voter's own"); standIn = true; }
        const inner = dec(datum.value[1].value.item.value); if (inner.major !== 4) no("the group isn't shown");
        people = inner.value.map(p => hex(p.value.item.value[0].value));
      }
      const seen = new Set(), votes = list.value.map(([id, p]) => {
        if (id.major !== 4 || id.value.length !== 2 || p.major !== 4 || p.value.length !== 2) no("unreadable votes");
        const txId = bytes32(id.value[0], 32), index = uint(id.value[1], 65535n), code = uint(p.value[0], 2n), a = p.value[1];
        if (seen.has(txId + "#" + index)) no("unreadable votes"); seen.add(txId + "#" + index);
        if (a.major !== 4 || a.value.length !== 2 || a.value[0].major !== 3) no("a vote without a rationale");
        const url = Array.from(a.value[0].value, x => String.fromCharCode(x)).join(""), hash = bytes32(a.value[1], 32);
        if (!/^(ipfs|https):\/\/[!-~]{1,120}$/.test(url)) no("the rationale's address is unreadable");
        return { action: actionId(txId, index), txId, index, vote: WORD[code], kind: KIND[code], url, hash };
      });
      if (!votes.length) no("no votes");
      r = { txId: hex(blake2b(body.raw, 32)), mainnet, voter: C.makeId("hot", { kind: kind ? "script" : "key", hash: voterHash }), votes, fee: num(2), people, standIn,
            payer: C.bech32(mainnet ? "addr" : "addr_test", back[0].value), returned: back[1].value, inputs: untag(get(body, 0)).value.length,
            signers: group ? untag(get(body, 14)).value.map(k => hex(k.value)) : null, until: mainnet ? C.slotDate("mainnet", num(3)) : null, lastSlot: num(3), from: get(body, 8) ? (mainnet ? C.slotDate("mainnet", num(8)) : num(8)) : null };
    } catch (e) { if (/^Don't sign/.test(e.message)) throw e; no("unreadable"); }
    return r;
  }
  const CONTEXT = "067161c367c84d27fc158583fdb009e026e84ece3333a602418fd514c975edf4";      // the technical block that Countersign puts in every rationale (rationale.js)
  /** bytes: a rationale file. Finds the vote it belongs to, by fingerprint. Returns { vote, hash, sameAction, others, tally, parts }, or unreadable: why it can't be shown.
   *  A rationale is about one action. others: votes that point to this file although it isn't about their action. */
  function matchRationale(r, bytes) {
    const hash = hex(blake2b(bytes, 32)), votes = r.votes.filter(v => v.hash === hash); let vote = votes[0]; if (!vote) return { vote: null, hash };
    // Read strictly: if a field is there twice, this page would show one text while others read the other.
    // Letters in the texts may be written as escapes, which all programs read the same way. Field names may not.
    const plain = t => { try { JSON.parse(t); } catch { return t; } return t.replace(/"(?:[^"\\]|\\.)*"(?=(\s*:)?)/g, (x, name) => name ? x : JSON.stringify(JSON.parse(x))); };
    let j = null, wrong = ""; try { j = C.readFile(plain(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); } catch (e) { wrong = /^Don't use/.test(e.message) ? "It is written in a way that other programs can read differently." : ""; }
    const b = j && j.body && typeof j.body === "object" && !Array.isArray(j.body) ? j.body : null;
    if (!b) return { vote, hash, unreadable: wrong || "It can't be read as a rationale." };
    // Characters that can't be seen, or that turn the text around, are written out. (Not those that emoji and some languages need.)
    const seen = s => s.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\u2800]/gu, c => /[\u00ad\u200c\u200d\ufe0f]/.test(c) ? c : `[hidden character U+${c.codePointAt(0).toString(16).toUpperCase()}]`);
    const text = v => seen(typeof v === "string" ? v : JSON.stringify(v, null, 2)), LONG = ["summary", "rationaleStatement", "precedentDiscussion", "counterargumentDiscussion", "conclusion"];
    const partName = k => seen(k);
    const plainTally = t => t && typeof t === "object" && Object.keys(t).every(k => TALLY.includes(k) && Number.isInteger(t[k]));
    // Everything in the file is shown: the known texts first, then whatever else it holds.
    const parts = [...LONG.filter(k => k in b), ...Object.keys(b).filter(k => !LONG.includes(k) && k !== "govActionId" && !(k === "internalVote" && plainTally(b[k])))].map(k => ({ name: partName(k), known: LONG.includes(k) || k === "references", text: text(b[k]) }));
    if (Array.isArray(j.authors) ? j.authors.length : j.authors) parts.push({ name: "authors", known: true, text: text(Array.isArray(j.authors) && j.authors.every(a => a && Object.keys(a).join() === "name" && typeof a.name === "string") ? j.authors.map(a => a.name).join(", ") : j.authors) });
    const usual = { "@context": x => hex(blake2b(new TextEncoder().encode(JSON.stringify(x)), 32)) === CONTEXT, hashAlgorithm: x => x === "blake2b-256", body: () => true, authors: () => true };
    for (const k of Object.keys(j)) if (!(Object.hasOwn(usual, k) && usual[k](j[k]))) parts.push({ name: partName(k), known: false, text: text(j[k]) });
    vote = votes.find(v => v.action === b.govActionId) || vote; const others = votes.filter(v => v.action !== b.govActionId);
    return { parts, vote, hash, sameAction: !others.length, others, tally: b.internalVote && typeof b.internalVote === "object" ? b.internalVote : null };
  }
  return { read, explain, matchRationale };
});
