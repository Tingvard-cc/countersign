// The offline page's reading of body.json: honest votes are shown, and files made to mislead a signer are refused.
//   node test/voteview.test.js
"use strict";
const assert = require("node:assert"), cr = require("node:crypto"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const V = require("../voteview"), C = require("../offline");
const { Raw, CMap, Tag, Indef, enc, hex, unhex, concat, set } = C;
const rnd = n => new Uint8Array(cr.randomBytes(n)), wallet = main => concat([Uint8Array.of(main ? 0x61 : 0x60), rnd(28)]), ascii = s => new TextEncoder().encode(s);
const text = b => new Raw(concat([b.length < 24 ? Uint8Array.of(0x60 + b.length) : Uint8Array.of(0x78, b.length), b])), slot = days => Math.floor(Date.now() / 1000 + days * 86400) - C.SLOT_ZERO.mainnet;
const votes = (voter, { url = ascii("ipfs://Qm" + "a".repeat(44)), code = 1, n = 1, index = 0 } = {}) => new CMap([[voter, new CMap(Array.from({ length: n }, () => [[rnd(32), index], [code, [text(url), rnd(32)]]]))]]);
const file = (tx, more = "") => `{"type":"Tx ConwayEra","description":"Ledger Cddl Format",${more}"cborHex":"${tx}"}`, look = tx => V.explain(V.read(file(tx))), bad = (what, tx) => assert.throws(() => look(tx), /Don't sign/, what);
let refused = 0; const refuse = (...a) => { bad(...a); refused++; };

// ── One key ──
const simple = (o = {}) => hex(enc([new CMap([[0, set([[rnd(32), 0]])], [1, [[wallet(o.main), 5000000]]], [2, 200000], [3, o.until ?? slot(3)], ...(o.more || []), [19, o.votes || votes([0, rnd(28)], o)]]), new CMap([]), true, null]));
for (const o of [{}, { n: 24 }, { index: 256 }, { index: 65535 }, { code: 0, main: true }]) { const r = look(simple(o)); assert.equal(r.votes.length, o.n || 1); assert.equal(r.votes[0].index, o.index || 0); assert.equal(r.votes[0].vote[0], o.code === 0 ? "N" : "Y"); assert.equal(r.inputs, 1); }
const later = look(simple({ main: true, until: slot(400) })); assert(later.until - Date.now() > 399 * 864e5); assert(isNaN(look(simple({ main: true, until: 2n ** 64n - 1n })).until));
assert(look(simple({ main: true, more: [[8, slot(1)]] })).from instanceof Date);
refuse("index too large", simple({ index: 65536 })); refuse("unknown vote", simple({ code: 3 })); refuse("a DRep", simple({ votes: votes([2, rnd(28)]) })); refuse("short voter", simple({ votes: votes([0, rnd(27)]) }));
for (const u of ["ipfs://a\u202e b", "\ufeffipfs://a", "ipfs://a b", "javascript:x", "ipfs://"]) refuse("address " + JSON.stringify(u), simple({ url: ascii(u) }));
refuse("a certificate", simple({ more: [[4, set([])]] })); refuse("no votes", simple({ votes: votes([0, rnd(28)], { n: 0 }) }));

// ── One file, two transactions: programs differ on which one they take ──
const a = simple(), b = simple();
for (const t of [file(a, `"cborHex":"${b}",`), file(a, `"cbor\\u0048ex":"${b}",`), file(a, `"other":1,`), file(a).replace('"type"', '"type":"x","type"')]) { assert.throws(() => V.read(t), /Don't/); refused++; }
assert.equal(V.read(JSON.stringify(JSON.parse(file(a)), null, 4) + "\n"), a);

// ── A credential manager group ──
const hot = { policy: C.HOT_POLICY, name: hex(rnd(28)) + "2301", lockHash: hex(rnd(28)) }, cold = { policy: hex(rnd(28)), name: hex(rnd(28)) + "2300", lockHash: hex(rnd(28)) };
hot.credential = C.hotCredentialOf(hot.name); hot.id = C.makeId("hot", { kind: "script", hash: hot.credential });
// Voting tokens and credentials of committee members on mainnet (21 December 2026): the contracts in offline.js give the same credentials.
for (const [name, credential] of [["0bba7b6f2f7473fbb2dd6a8b0ce2946eb0c871f856cfb07d99fabd612300", "84feba943c574d25984175cf8257959e6b3a1c64143d85e64fef6bd5"], ["b547c30e21dc1f73216d426ef2fd2a2b3565c801bc4d5f82173f2a5e2301", "2ea7a78eb914d988b9d368ed88906f3bc9fc5421667dea6a366710ec"]]) assert.equal(C.hotCredentialOf(name), credential);
const voters = [0, 1, 2].map(() => ({ keyHash: hex(rnd(28)), certHash: hex(rnd(32)) })), datum = enc(new Indef(voters.map(p => new Tag(121, new Indef([unhex(p.keyHash), unhex(p.certHash)]))))), at = (d, net) => concat([Uint8Array.of(net ? 0x71 : 0x70), unhex(d.lockHash)]);
const out = (d, net, assets) => new CMap([[0, at(d, net)], [1, [6000000, assets || new CMap([[unhex(d.policy), new CMap([[unhex(d.name), 1]])]])]], [2, [1, new Tag(24, datum)]]]);
const group = ({ net = true, d = hot, voter = [1, unhex(hot.credential)], o = out(d, net), pays = net, more = [] } = {}) => { const w = wallet(pays); return hex(enc([new CMap([[0, set([[rnd(32), 0], [rnd(32), 1]])], [13, set([[rnd(32), 0]])], [1, [o, [w, 5000000]]], [16, [w, 4000000]], [17, 600000], [2, 400000], [3, slot(3)], [14, set(voters.slice(0, 2).map(p => unhex(p.keyHash)))], [11, rnd(32)], ...more, [19, votes(voter)]]), new CMap([]), true, null])); };
for (const net of [true, false]) { const r = look(group({ net })); assert.deepEqual([r.people, r.signers.length, r.standIn, r.mainnet, r.voter], [voters.map(p => p.keyHash), 2, false, net, hot.id]); }
refuse("the seat's own token, with another voter", group({ d: cold, voter: [0, rnd(28)] })); refuse("the seat's own token, with this voter", group({ d: cold }));
refuse("another group's token", group({ d: { ...hot, name: hex(rnd(30)) } })); refuse("no token", group({ o: out(hot, true, new CMap([])) }));
refuse("two tokens", group({ o: out(hot, true, new CMap([[unhex(hot.policy), new CMap([[unhex(hot.name), 1]])], [unhex(cold.policy), new CMap([[unhex(cold.name), 1]])]])) }));
refuse("a mainnet script with a test wallet", group({ d: cold, pays: false })); refuse("a reference to the seat's token", group({ more: [[18, set([[rnd(32), 0]])]] }));
assert.equal(look(group({ net: false, d: { ...hot, policy: "11".repeat(28) } })).standIn, true);     // the local test network's own contracts: shown as practice only
// ── The rationale: everything in the file is shown, and a file that programs read differently is refused ──
const context = require("../rationale").build({ govActionId: "x", summary: "", rationale: "", precedent: "", counter: "", conclusion: "", references: [], authors: [] }, {}, null)["@context"];
const doc = { "@context": context, hashAlgorithm: "blake2b-256", body: { govActionId: "x", summary: "S", rationaleStatement: "STATEMENT", precedentDiscussion: "P", counterargumentDiscussion: "C", conclusion: "K", internalVote: { constitutional: 2 }, references: [{ uri: "ipfs://r" }], comment: "EXTRA" }, authors: [{ name: "Example" }], note: "OUTSIDE" };
const match = t => { const bytes = ascii(t); return V.matchRationale({ votes: [{ hash: hex(C.blake2b(bytes, 32)), action: "x" }] }, bytes); }, m1 = match(JSON.stringify(doc, null, 2));
for (const t of ["S", "STATEMENT", "P", "C", "K", "ipfs://r", "EXTRA", "OUTSIDE", "Example"]) assert(m1.parts.some(p => p.text.includes(t)), t);
assert.deepEqual(m1.parts.filter(p => !p.known).map(p => p.name), ["comment", "note"]); assert.equal(m1.sameAction, true);
for (const x of [{ "@context": { ...context, "HIDDEN": 1 } }, { hashAlgorithm: "HIDDEN" }, { "@context": "HIDDEN" }]) assert(match(JSON.stringify({ ...doc, ...x })).parts.some(p => !p.known && p.text.includes("HIDDEN")));
assert(match(JSON.stringify({ ...doc, body: { ...doc.body, internalVote: { constitutional: 2, hidden: "HIDDEN" } } })).parts.some(p => p.text.includes("HIDDEN")));
for (const x of [{ authors: [{ name: { x: "HIDDEN" } }] }]) assert(match(JSON.stringify({ ...doc, ...x })).parts.some(p => p.text.includes("HIDDEN")));
assert.match(match(JSON.stringify({ ...doc, body: { ...doc.body, summary: "a\u202eb\u{e0041}é" } })).parts[0].text, /^a\[hidden character U\+202E\]b\[hidden character U\+E0041\]é$/u);
assert.equal(match(JSON.stringify({ ...doc, body: { ...doc.body, summary: "Åse: \"é\"" } }).replace(/[^\x00-\x7f]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))).parts[0].text, 'Åse: "é"');
assert(match(JSON.stringify(doc).replace('"summary"', '"s\\u0075mmary"')).unreadable);
for (const b of ["1f", "3f", "df00"]) assert.throws(() => C.dec(unhex(b)), /bad CBOR/);
// One rationale, two votes: it explains only the vote on its own action, whichever comes first
const tid = rnd(32), tid2 = rnd(32), about = t => C.bech32("gov_action", concat([t, Uint8Array.of(0)])), shared = ascii(JSON.stringify({ ...doc, body: { ...doc.body, govActionId: about(tid) } })), rh = C.blake2b(shared, 32);
const pair = (...ts) => look(simple({ main: true, votes: new CMap([[[0, rnd(28)], new CMap(ts.map(t => [[t, 0], [1, [text(ascii("ipfs://x")), rh]]]))]]) })); assert.equal(V.matchRationale(pair(tid), shared).sameAction, true);
for (const ts of [[tid, tid2], [tid2, tid]]) { const m = V.matchRationale(pair(...ts), shared); assert.deepEqual([m.sameAction, m.vote.action, m.others.map(v => v.action)], [false, about(tid), [about(tid2)]]); refused++; }
// Only the two known networks
const from = head => hex(enc([new CMap([[0, set([[rnd(32), 0]])], [1, [[concat([Uint8Array.of(head), rnd(28)]), 5000000]]], [2, 200000], [3, 9], [19, votes([0, rnd(28)])]]), new CMap([]), true, null]));
assert.deepEqual([look(from(0x60)).mainnet, look(from(0x61)).mainnet], [false, true]); for (const n of [0x62, 0x63, 0x6f]) refuse("network " + n, from(n));
// The page itself: it shows every part and every warning
const pageFile = fs.readFileSync(path.join(__dirname, "..", "check.html"), "utf8"), page = vm.runInNewContext(/const esc = [^\n]*/.exec(pageFile)[0] + /const box = [^\n]*/.exec(pageFile)[0] + "const NAMES = {};" + /const PARTS = [\s\S]*?\n  }\n/.exec(pageFile)[0] + "; rationaleHtml");
assert.match(page({ vote: { vote: "Yes", action: "A1" }, others: [{ vote: "No", action: "A2" }], sameAction: false }), /More than one vote.*No: A2.*Don't sign/s);
const shows = x => page({ ...match(typeof x === "string" ? x : JSON.stringify({ ...doc, ...x })), sameAction: true });
for (const [x, want] of [[{ constructor: "HIDDEN" }, /<b><bdi>constructor<.*don't normally.*HIDDEN/], [{ "a\u202eb": "HIDDEN" }, /a\[hidden character U\+202E\]b/], [{ "@context": "https://example.org/HIDDEN" }, /another tool.*HIDDEN/], ['{"body":1}', /can't be read.*Don't sign/], [{ note: "<img src=x>" }, /&lt;img src=x&gt;/]]) assert.match(shows(x).replace(/\n/g, " "), want);
const t0 = JSON.stringify(doc); for (const t of [t0.replace('"body":', '"body":{"summary":"other"},"body":'), t0.replace('"summary":', '"summary":"other","summary":'), "[]", "x", '{"body":5}']) { assert(match(t).unreadable, t); refused++; }
console.log(`offline checks passed: honest votes shown, ${refused} tricks refused`);
