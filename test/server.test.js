// The voting workspace from login to a cast vote, against a pretend chain on this computer. Nothing leaves it.
//   node test/server.test.js
"use strict";
const assert = require("node:assert"), http = require("node:http"), crypto = require("node:crypto"), fs = require("node:fs"), os = require("node:os"), path = require("node:path"), { spawn } = require("node:child_process");
const { blake2b224, blake2b256 } = require("../blake2b"), ns = require("../nativescript"), R = require("../rationale"), C = require("../offline"), VoteView = require("../voteview");
const wait = ms => new Promise(r => setTimeout(r, ms)), COLD = "11".repeat(28);

const keys = [0, 1, 2].map(() => { const k = crypto.generateKeyPairSync("ed25519"), vkey = k.publicKey.export({ format: "der", type: "spki" }).subarray(12); return { key: k.privateKey, vkey, hash: blake2b224(vkey) }; });
const script = { type: "atLeast", required: 2, scripts: keys.map(k => ({ type: "sig", keyHash: k.hash })) };
const action = b => C.bech32("gov_action", Uint8Array.from([...Buffer.alloc(32, b), 0]));
const A = action(0x22), B = action(0x33);

// ── A pretend chain service and IPFS store ──
const chain = { slot: 1000000, onchain: [], submits: [], ipfs: {}, spent: [], answer: "id", voted: [], deep: 9, silent: false, during: null };
const chainServer = http.createServer(async (q, r) => {
  const parts = []; for await (const c of q) parts.push(c); const b = Buffer.concat(parts), p = new URL(q.url, "http://x").pathname.replace("/api/v1", "");
  const J = o => { r.writeHead(200, { "Content-Type": "application/json" }); r.end(JSON.stringify(o)); };
  if (p === "/tip") return J([{ epoch_no: 100, abs_slot: chain.slot }]);
  if (p === "/epoch_params") return J([{ min_fee_a: 44, min_fee_b: 155381 }]);
  if (p === "/committee_info") return J([{ members: [{ cc_cold_hex: COLD, cc_hot_hex: ns.hash(script), cc_hot_has_script: true, status: "authorized" }] }]);
  if (p === "/committee_votes") return J(chain.voted.map(x => ({ proposal_id: x })));
  if (p === "/proposal_list") return J([A, B].map(id => ({ proposal_id: id })));
  if (p === "/address_utxos") return J([{ tx_hash: chain.wallet || "aa".repeat(32), tx_index: 0, value: "20000000", asset_list: [] }]);
  if (p === "/address_info") return J([{ balance: "20000000" }]);
  if (p === "/utxo_info" && chain.asked) { const f = chain.asked; chain.asked = null; f(); }
  if (p === "/utxo_info") return J(JSON.parse(b)._utxo_refs.map(x => ({ tx_hash: x.split("#")[0], tx_index: +x.split("#")[1], is_spent: chain.spent.includes(x) })));
  if (p === "/tx_status" && chain.silent) { r.writeHead(429); return r.end("busy"); }
  if (p === "/tx_status") return J(JSON.parse(b)._tx_hashes.map(h => ({ tx_hash: h, num_confirmations: chain.onchain.includes(h) ? chain.deep : null })));
  if (p === "/submittx") { chain.submits.push(b); const t = C.dec(b); return J(chain.answer === "id" ? Buffer.from(C.blake2b(t.value[0].raw, 32)).toString("hex") : chain.answer); }
  if (p === "/ipfs/add") { if (chain.during) { const f = chain.during; chain.during = null; await f(); } const c = "Qm" + crypto.createHash("sha256").update(b).digest("hex").slice(0, 44); chain.ipfs[c] = b; return J({ cid: c }); }
  if (p.startsWith("/ipfs/") && chain.ipfs[p.slice(6)]) { r.writeHead(200); return r.end(chain.ipfs[p.slice(6)]); }
  r.writeHead(404); r.end();
});

(async () => {
  // ── The rules, without a server ──
  const n = (y, no, a, d, g) => ({ constitutional: y, unconstitutional: no, abstain: a, didNotVote: d, againstVote: g });
  assert.equal(R.decide(n(2, 0, 0, 1, 0), 3).vote, "constitutional");
  assert.equal(R.decide(n(0, 2, 1, 0, 0), 3).vote, "unconstitutional");
  for (const x of [n(1, 0, 0, 2, 0), n(5, 0, 0, -2, 0), n("2", 0, 0, 1, 0), n(2, 0, 0, 0, 0), n(1.5, 0, 0, 1.5, 0), { ...n(2, 0, 0, 1, 0), x: 1 }, null]) assert.equal(R.decide(x, 3).vote, null);
  assert.equal(R.decide(n(1, 0, 2, 0, 0), 3).vote, "constitutional", "abstentions drop out of the count");
  assert.equal(R.decide(n(1, 0, 1, 1, 0), 3).vote, "constitutional"); assert.equal(R.decide(n(0, 1, 2, 0, 0), 3).vote, "unconstitutional");
  assert.equal(R.decide(n(2, 1, 0, 1, 0), 4).vote, "constitutional"); assert.equal(R.decide(n(1, 1, 1, 0, 0), 3).vote, "abstain", "a tie is an Abstain");
  assert.equal(R.decide(n(1, 0, 0, 3, 0), 4).vote, null, "more than half must vote"); assert.equal(R.decide(n(1, 0, 0, 0, 2), 3).vote, "constitutional");
  assert.equal(R.decide(n(0, 0, 1, 2, 0), 3).vote, null, "one person can't decide an Abstain"); assert.equal(R.decide(n(0, 0, 2, 1, 0), 3).vote, "abstain");
  assert.match(R.notReady({ body: { internalVote: n(2, 0, 0, 1, 0), conclusion: "It is unconstitutional." } }, 3), /does not read/);
  const draft = { govActionId: A, authorName: "Example Committee", summary: "Sum | mary", statement: "First.\n\n## My own heading\n\nMore.", discussion: "", counterarguments: "", conclusion: "The action is constitutional.", refs: [{ type: "Other", label: "a | b", url: "https://example.org/x|y" }] };
  assert.equal(R.content(R.parse(R.write(draft, n(1, 1, 1, 0, 0), "", ""))), R.content(draft), "everything comes back, headings and | included");
  assert.throws(() => R.write({ ...draft, summary: "x\n## Conclusion\ny" }), /twice/);
  assert.match(R.problems({ ...draft, refs: [{ type: "Other", label: "x", url: "javascript:alert(1)" }] }).join(), /https/);
  assert.match(R.problems({ ...draft, refs: [{ type: "Other", label: "x", url: "" }] }).join(), /no address/);

  await new Promise(r => chainServer.listen(0, "127.0.0.1", r));
  const chainUrl = `http://127.0.0.1:${chainServer.address().port}`, dir = fs.mkdtempSync(path.join(os.tmpdir(), "countersign-")), port = 20000 + crypto.randomInt(20000);
  const people = ["alex", "sam", "robin"].map((id, i) => ({ id, name: id[0].toUpperCase() + id.slice(1), admin: i === 0, keyHash: keys[i].hash }));
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ member: { name: "Example Committee", coldCredentialHex: COLD }, network: "devnet", koiosUrl: chainUrl + "/api/v1", people, credential: { type: "native-script", script } }));
  let log = "", child;
  const start = async () => {
    log = ""; child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, DATA_DIR: dir, PORT: String(port), DISCORD_WEBHOOK: "not-an-address/HOOKSECRET" } });
    child.stdout.on("data", d => log += d); child.stderr.on("data", d => log += d);
    for (let i = 0; i < 100 && !/running/.test(log); i++) await wait(100); assert.match(log, /running/, log); await wait(100);
  };
  const base = `http://127.0.0.1:${port}`, tokens = {};
  const call = async (who, route, body, extra = {}) => {
    const [method, p] = route.split(" ");
    const r = await fetch(base + p, { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(tokens[who] ? { "X-Token": tokens[who] } : {}), ...extra }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, j };
  };
  const ok = async (...a) => { const r = await call(...a); assert.equal(r.status, 200, a[1] + ": " + JSON.stringify(r.j)); return r.j; };
  const refused = async (status, why, ...a) => { const r = await call(...a); assert.equal(r.status, status, a[1] + ": " + JSON.stringify(r.j)); assert.match(JSON.stringify(r.j), why); };
  const raw = p => new Promise((ok, bad) => { const q = http.request({ host: "127.0.0.1", port, path: p }, r => { r.resume(); ok(r.statusCode); }); q.on("error", bad); q.end(); });

  try {
    await start();
    // ── One-time passwords, and nothing before choosing one's own ──
    const once = Object.fromEntries([...log.matchAll(/^ +(Alex|Sam|Robin): (\S+)$/gm)].map(m => [m[1].toLowerCase(), m[2]]));
    assert.equal(new Set(Object.values(once)).size, 3, "three different passwords in the log"); assert(!fs.readFileSync(path.join(dir, "config.json"), "utf8").includes(once.alex));
    for (const { id } of people) {
      const l = await ok(id, "POST /api/auth", { userId: id, password: once[id] }); assert.equal(l.choose, true); tokens[id] = l.token;
      await refused(403, /own password/, id, "GET /api/markdowns"); await refused(400, /at least 10/, id, "POST /api/auth/password", { newPassword: "short" }); await refused(400, /other than/, id, "POST /api/auth/password", { newPassword: once[id] });
      await ok(id, "POST /api/auth/password", { newPassword: "my-own-password-" + id }); await ok(id, "GET /api/markdowns");
    }
    const second = (await ok("x", "POST /api/auth", { userId: "sam", password: "my-own-password-sam" })).token; tokens.second = second;
    await refused(403, /Admin/, "sam", "POST /api/auth/reset-password", { targetUserId: "robin" });
    await ok("sam", "POST /api/auth/password", { newPassword: "another-password-sam" }); await refused(401, /Not auth/, "second", "GET /api/markdowns");
    const reset = (await ok("alex", "POST /api/auth/reset-password", { targetUserId: "robin" })).password; await refused(401, /Not auth/, "robin", "GET /api/markdowns");
    tokens.robin = (await ok("x", "POST /api/auth", { userId: "robin", password: reset })).token; await ok("robin", "POST /api/auth/password", { newPassword: "my-own-password-robin" });

    // ── Bad requests are answered, and the server lives on ──
    await raw("//"); await raw("//["); await raw("/api/%"); await raw("/x");
    for (const b of ["null", "[]", "3", "{", "\"x\""]) { await refused(400, /Bad request/, "alex", "POST /api/vote/start", b); await refused(400, /Bad request/, "x", "POST /api/auth", b); }
    await refused(413, /large/, "x", "POST /api/auth", { userId: "x".repeat(20000) });
    await refused(415, /JSON/, "alex", "POST /api/vote/start", "{}", { "Content-Type": "text/plain" });
    await refused(403, /another website/, "alex", "POST /api/vote/start", {}, { Origin: "https://evil.example" });
    await refused(401, /Not auth/, "x", "GET /api/markdowns"); await refused(401, /Not auth/, "x", "GET /api/markdowns?token=" + tokens.alex);
    for (const f of ["../settings.json", "..", "...md", "a/../../x.md", ".md"]) await refused(400, /can't be used/, "alex", "GET /api/markdown?file=" + encodeURIComponent(f));
    const vote = await fetch(base + "/"); assert.match(vote.headers.get("content-security-policy"), /connect-src 'self'/); assert.equal((await fetch(base + "/api/members")).headers.get("access-control-allow-origin"), null);

    // ── Internal votes count for one text ──
    let textId = null;
    const save = async d => { const r = await ok("alex", "POST /api/save-markdown", { filename: "first", content: R.write(d), base: textId }); textId = r.id; return r; };
    const cast = (who, v, content) => ok(who, "POST /api/vote", { file: "first.md", vote: v, content });
    let s = await save(draft);
    await cast("alex", "yes", s.id); await cast("sam", "yes", s.id); await refused(409, /has changed/, "robin", "POST /api/vote", { file: "first.md", vote: "yes", content: "old" });
    await ok("alex", "POST /api/status", { file: "first.md", status: "approved", content: s.id });
    assert.equal((await ok("alex", "GET /api/status?file=first.md")).status, "approved");
    await refused(409, /Someone else/, "robin", "POST /api/save-markdown", { filename: "first", content: R.write({ ...draft, summary: "Other" }), base: "old" });
    await refused(409, /already a draft/, "robin", "POST /api/save-markdown", { filename: "first", content: R.write({ ...draft, summary: "Other" }) });
    await refused(409, /Only they/, "alex", "POST /api/vote", { file: "first.md", vote: "no", content: s.id, targetUserId: "sam" });
    await ok("alex", "POST /api/vote", { file: "first.md", vote: "yes", content: s.id, targetUserId: "robin" }); assert.equal((await ok("sam", "GET /api/votes?file=first.md")).by.robin, "alex"); await cast("robin", null, s.id);
    const edited = await save({ ...draft, conclusion: "The action is unconstitutional." });
    const v1 = await ok("alex", "GET /api/votes?file=first.md"); assert.deepEqual([v1.votes, v1.stale], [{}, ["alex", "sam"]]); assert.equal((await ok("alex", "GET /api/status?file=first.md")).status, "review");
    assert.match((await ok("alex", "POST /api/save-json", { file: "first.md", content: edited.id })).warning, /No majority/);
    s = await save(draft); assert.deepEqual((await ok("alex", "GET /api/votes?file=first.md")).votes, { alex: "yes", sam: "yes" });
    const vf = path.join(dir, "votes", "first.json"), vt = fs.readFileSync(vf, "utf8"); fs.writeFileSync(vf, vt.replace('"name": "Alex"', '"name": "Someone who left"'));      // the id has another person now
    const v2 = await ok("alex", "GET /api/votes?file=first.md"); assert.deepEqual([v2.votes, v2.stale], [{ sam: "yes" }, ["alex"]]);
    fs.writeFileSync(vf, vt.replace('"name": "Sam"', '"name": "Someone who left"')); await ok("alex", "POST /api/vote", { file: "first.md", vote: "yes", content: s.id, targetUserId: "sam" });      // what a former holder of the id voted isn't protected
    // Votes saved before they carried names get one at the first start, and still count
    fs.writeFileSync(vf, vt.replace(/ *"name": "[^"]*",\n/g, "")); assert(!/"name"/.test(fs.readFileSync(vf, "utf8"))); const gone = new Promise(r => child.on("exit", r)); child.kill(); await gone; await start();
    for (const [id, password] of [["alex", "my-own-password-alex"], ["sam", "another-password-sam"], ["robin", "my-own-password-robin"]]) tokens[id] = (await ok("x", "POST /api/auth", { userId: id, password })).token;
    assert.deepEqual((await ok("alex", "GET /api/votes?file=first.md")).votes, { alex: "yes", sam: "yes" }); fs.writeFileSync(vf, vt);

    // ── The document is made on the server, and uploaded only while it is still right ──
    const upload = async () => (await call("alex", "POST /api/upload-all", {})).j.toString();
    assert.match(await upload(), /changed after the JSON was saved/);
    const j = await ok("alex", "POST /api/save-json", { file: "first.md", content: s.id, filename: "x", markdownFile: "y" }); assert.equal(j.warning, null);
    assert.deepEqual(JSON.parse(j.text).body.internalVote, n(2, 0, 0, 1, 0));
    await cast("robin", "no", s.id); assert.match(await upload(), /changed after the JSON was saved/);
    await cast("robin", null, s.id);
    chain.during = () => cast("robin", "no", s.id); assert.match(await upload(), /changed after/, "a vote during the upload stops it"); assert.equal((await ok("alex", "GET /api/archive")).entries.length, 0);
    await cast("robin", null, s.id); assert.match(await upload(), /Vote opened/);

    // ── Signing: the signers' own page reads the same votes from the transaction ──
    const st = () => ok("alex", "GET /api/vote/status"), sign = (i, txId) => { const sig = crypto.sign(null, Buffer.from(txId, "hex"), keys[i].key); return JSON.stringify({ type: "TxWitness ConwayEra", cborHex: Buffer.concat([Buffer.from("82008258" + "20", "hex"), keys[i].vkey, Buffer.from("5840", "hex"), sig]).toString("hex") }); };
    await ok("alex", "POST /api/vote/claim", {}); let v = await ok("sam", "POST /api/vote/claim", {}); assert(v.tx && v.tx.checks.every(c => c[1]));
    const b1 = await ok("alex", "GET /api/vote/body"), e1 = VoteView.explain(VoteView.read(JSON.stringify(b1.envelope)));
    assert.equal(e1.txId, v.tx.txId); assert.deepEqual([e1.votes.length, e1.votes[0].action, e1.votes[0].vote, e1.votes[0].hash, e1.voter.slice(0, 7)], [1, A, "Yes (Constitutional)", blake2b256(Buffer.from(j.text)), "cc_hot1"]);
    const m = VoteView.matchRationale(e1, Buffer.from(j.text)); assert(m.vote && m.sameAction); assert.equal(VoteView.matchRationale(e1, Buffer.from(j.text + " ")).vote, null);
    for (const [name, change] of [["a certificate", x => x.push([4, []])], ["mint", x => x.push([9, new C.CMap([])])], ["a huge fee", x => { x.find(p => p[0] === 2)[1] = 9000000n; }]]) {
      const t = C.dec(Uint8Array.from(Buffer.from(b1.envelope.cborHex, "hex"))), entries = t.value[0].value.map(([k, w]) => [Number(k.value), new C.Raw(w.raw)]); change(entries);
      assert.throws(() => VoteView.explain(Buffer.from(C.enc([new C.CMap(entries), new C.Raw(t.value[1].raw), true, null])).toString("hex")), /Don't sign/, name);
    }

    // ── One person's draft can't take the place of what the team agreed on ──
    const lone = await ok("robin", "POST /api/save-markdown", { filename: "lone", content: R.write({ ...draft, summary: "Mine" }) });
    await ok("robin", "POST /api/save-json", { file: "lone.md", content: lone.id }); assert.match(await upload(), /No majority/);
    v = await ok("alex", "GET /api/vote/status"); assert.deepEqual([v.outdated, v.claims.length], [null, 2]);
    await ok("robin", "DELETE /api/markdown?file=lone.md"); assert.deepEqual((await ok("alex", "GET /api/pending")).files, []);

    // ── A corrected rationale, same vote: the running round is closed, and the old signatures are useless ──
    const early = sign(0, v.tx.txId); await ok("alex", "POST /api/vote/witness", { name: "a", text: early });
    await ok("alex", "POST /api/archive/restore", { slug: "rationale-" + A });
    await refused(409, /taken back/, "sam", "POST /api/vote/witness", { name: "b", text: sign(1, v.tx.txId) });
    textId = (await ok("alex", "GET /api/markdown?file=first.md")).id; s = await save({ ...draft, discussion: "A corrected paragraph." }); for (const who of ["alex", "sam"]) await cast(who, "yes", s.id);
    await ok("alex", "POST /api/save-json", { file: "first.md", content: s.id }); assert.match(await upload(), /Vote opened/);
    v = await st(); assert.deepEqual([v.claims.length, v.tx, v.outdated], [0, null, null]); assert.notEqual(v.votes[0].hash, e1.votes[0].hash); assert.deepEqual(v.votes[0].internalVote, n(2, 0, 0, 1, 0));
    assert.equal(fs.readdirSync(path.join(dir, "archive", ".previous")).length, 1, "the earlier version is kept");
    await ok("sam", "POST /api/vote/claim", {}); v = await ok("robin", "POST /api/vote/claim", {});
    await refused(400, /does not sign the current/, "alex", "POST /api/vote/witness", { name: "a", text: early });
    for (const t of ["{}", "x".repeat(20000), JSON.stringify({ type: "TxWitness ConwayEra", cborHex: "9f".repeat(3000) }), JSON.stringify({ type: "TxWitness ConwayEra", cborHex: "9bffffffffffffffff" }), JSON.stringify({ type: "TxWitness ConwayEra", cborHex: "5bffffffffffffffff" })]) await refused(400, /./, "sam", "POST /api/vote/witness", { name: "b", text: t });

    // ── It expires; the same signers get a new one ──
    await refused(409, /still works/, "sam", "POST /api/vote/rebuild", {});
    const file = path.join(dir, "vote.json"), old = JSON.parse(fs.readFileSync(file)); assert(Math.abs(Date.parse(old.tx.until) - Date.now() - 3 * 864e5) < 60e3);
    old.tx.until = new Date(Date.now() - 1000).toISOString(); fs.writeFileSync(file, JSON.stringify(old)); chain.slot += 300000;
    await refused(409, /expired/, "sam", "POST /api/vote/witness", { name: "b", text: sign(1, v.tx.txId) });
    const was = v.tx.txId; v = await ok("sam", "POST /api/vote/rebuild", {}); assert.notEqual(v.tx.txId, was);
    await ok("sam", "POST /api/vote/witness", { name: "b", text: sign(1, v.tx.txId) }); await refused(400, /signatures are needed/, "sam", "POST /api/vote/submit", {});
    assert.equal((await ok("robin", "POST /api/vote/witness", { name: "c", text: sign(2, v.tx.txId) })).ready, true);

    // ── Sent is not cast: only the chain decides ──
    const kept0 = path.join(dir, "archive", "rationale-" + A), aside = path.join(dir, "aside"); chain.asked = () => fs.renameSync(kept0, aside);      // taken back while the chain is asked
    await refused(409, /taken back/, "sam", "POST /api/vote/submit", {}); assert.equal(chain.submits.length, 0, "nothing was sent"); fs.renameSync(aside, kept0);
    chain.answer = "accepted-but-dropped"; await refused(400, /unexpected answer/, "sam", "POST /api/vote/submit", {}); assert.equal((await st()).submitted, null);
    chain.answer = "id"; v = await ok("sam", "POST /api/vote/submit", {}); assert.equal(v.submitted, null); assert.equal(v.sent.txId, v.tx.txId);
    await refused(409, /already being signed/, "alex", "POST /api/vote/start", {}); await refused(409, /already sent/, "sam", "POST /api/vote/unclaim", {});
    assert(chain.submits[0].equals(chain.submits[1]), "sending again sends the same transaction");
    // No answer isn't "not there". A block or two isn't final. An expired one that was sent can be made again, and signed again.
    const sent = v.tx.txId; chain.silent = true; assert.match((await st()).silent, /didn't answer/); await refused(400, /didn't answer/, "sam", "POST /api/vote/submit", {}); await refused(400, /didn't answer/, "sam", "POST /api/vote/rebuild", {}); chain.silent = false;
    const kept = fs.readFileSync(file, "utf8"), late = JSON.parse(kept); late.tx.until = new Date(Date.now() - 1000).toISOString(); fs.writeFileSync(file, JSON.stringify(late)); chain.slot += 5;
    v = await ok("sam", "POST /api/vote/rebuild", {}); assert.deepEqual([v.sent, v.earlier, v.ready], [null, true, false]); await refused(400, /signatures are needed/, "sam", "POST /api/vote/submit", {}); await ok("sam", "POST /api/vote/unclaim", {});
    fs.writeFileSync(file, kept);

    // ── A chain service that lies: it hides the sent vote's payment so that another vote could be built beside it ──
    const submits = path.join(dir, "submitted.json"), list = JSON.parse(fs.readFileSync(submits)); assert.equal(list.length, 1, "remembered although it was cancelled or rebuilt");
    const other = JSON.parse(kept); other.votes[0].vote = "no"; other.tx = null; other.attempts = []; other.claims = other.claims.slice(0, 1); other.witnesses = []; fs.writeFileSync(file, JSON.stringify(other));
    chain.wallet = "bb".repeat(32); chain.spent.push("aa".repeat(32) + "#0"); await refused(400, /different vote on the same action was sent earlier/, "robin", "POST /api/vote/claim", {}); 
    chain.wallet = null; chain.spent.length = 0; fs.writeFileSync(file, kept);
    chain.spent.push("aa".repeat(32) + "#0"); await refused(409, /used by another/, "sam", "POST /api/vote/submit", {}); assert.equal((await st()).tx.spent, true); chain.spent.length = 0;
    chain.onchain.push(sent); chain.deep = 1; v = await st(); assert.deepEqual([v.submitted, v.seen], [null, true]); assert.match((await ok("sam", "POST /api/vote/submit", {})).note, /on the chain/);
    chain.deep = 3; v = await st(); assert.equal(v.submitted.txHash, sent);
    chain.voted.push(A); await refused(400, /Nothing pending/, "alex", "POST /api/vote/start", {});

    // ── A reset wins over logins that are under way. A stranger's guesses don't lock out a browser that has logged in before. ──
    const racing = Array.from({ length: 6 }, () => call("x", "POST /api/auth", { userId: "sam", password: "another-password-sam" })), fresh = (await ok("alex", "POST /api/auth/reset-password", { targetUserId: "sam" })).password;
    for (const r of await Promise.all(racing)) if (r.status === 200) { tokens.raced = r.j.token; await refused(401, /Not auth/, "raced", "GET /api/markdowns"); }
    const mark = (await ok("x", "POST /api/auth", { userId: "sam", password: fresh })).device; assert(!fs.readFileSync(path.join(dir, "config.json"), "utf8").includes(mark));

    // ── Guessing locks the guesser. A damaged password file locks everyone. ──
    const guesses = await Promise.all(Array.from({ length: 8 }, () => call("x", "POST /api/auth", { userId: "alex", password: "wrong-password" })));
    assert.deepEqual([guesses.filter(g => g.status === 401).length, guesses.filter(g => g.status === 429).length], [5, 3]);
    await Promise.all(Array.from({ length: 20 }, (_, i) => call("x", "POST /api/auth", { userId: "nobody" + i, password: "x" })));
    await refused(429, /Too many/, "x", "POST /api/auth", { userId: "sam", password: fresh }); await ok("x", "POST /api/auth", { userId: "sam", password: fresh, device: mark });
    await refused(429, /Too many/, "x", "POST /api/auth", { userId: "robin", password: "my-own-password-robin", device: mark });
    fs.writeFileSync(path.join(dir, "config.json"), "{ damaged"); await refused(500, /damaged/, "x", "POST /api/auth", { userId: "sam", password: fresh, device: mark });
    assert(!/Request failed/.test(log), log); assert.match(log, /check the address in DISCORD_WEBHOOK/); assert(!/HOOKSECRET/.test(log), "the secret address isn't logged");
    console.log("server checks passed");
  } finally { child.kill(); chainServer.close(); chainServer.closeAllConnections(); await wait(200); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
