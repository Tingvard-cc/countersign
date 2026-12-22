// node test/setup.test.js   a second setup: nobody keeps a login that now belongs to someone else
"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path"), http = require("node:http"), vm = require("node:vm"), { spawn } = require("node:child_process");
const wait = ms => new Promise(r => setTimeout(r, ms));

// ── Setting the tool up again after someone left: an old password must not open another person's account ──
async function twice() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "countersign-")), COLD = "11".repeat(28), HOT = "22".repeat(28), port = 3497, token = "throwaway-setup-token"; let child, log = "";
  const chain = http.createServer((q, r) => { r.writeHead(200, { "Content-Type": "application/json" }); r.end(JSON.stringify(q.url.includes("committee_info") ? [{ members: [{ cc_cold_hex: COLD, cc_hot_hex: HOT, cc_hot_has_script: false, status: "authorized" }] }] : [])); }); await new Promise(r => chain.listen(0, "127.0.0.1", r));
  const post = async (p, body, h = {}) => { for (let i = 0; ; i++) try { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: "POST", headers: { "Content-Type": "application/json", ...h }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() }; } catch (e) { if (i > 50) throw e; await wait(100); } };
  const start = () => { child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, DATA_DIR: dir, PORT: String(port), SETUP_TOKEN: token } }); child.stdout.on("data", d => log += d); child.stderr.on("data", d => log += d); };
  const stop = async () => { const gone = new Promise(r => child.on("exit", r)); child.kill(); await gone; }, ready = async () => { for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/members`, { redirect: "manual" })).status === 200) return; } catch { /* restarting */ } await wait(100); } throw new Error("not started: " + log); };
  const world = vm.createContext({ TextEncoder }); vm.runInContext(/function slug\([\s\S]*?\n}/.exec(fs.readFileSync(path.join(__dirname, "..", "setup.html"), "utf8"))[0], world); const slug = world.slug;
  const setup = (names, ids) => post("/api/setup/save", { settings: { member: { name: "Example", coldCredentialHex: COLD }, network: "devnet", koiosUrl: `http://127.0.0.1:${chain.address().port}/api/v1`, people: names.map((name, i) => ({ id: ids[i], name, admin: i === 0, ...(i ? {} : { keyHash: HOT }) })), credential: { type: "single-key" } } }, { "X-Token": token });
  try {
    // Names outside a–z get ids of their own, the same every time
    const used = new Set(), l = ["Иван", "Пётр", "Анна", "Åsa", "Alex"].map(n => slug(n, used)); assert.equal(new Set(l.map(x => x.replace(/-\d+$/, ""))).size, 5); assert.equal(l[4], "alex"); assert.equal(slug("Пётр", new Set()), l[1]);
    // Two windows save at once: one is refused, and the passwords of the other work
    start(); const two = await Promise.all([1, 2].map(() => setup(["Иван", "Пётр"], ["person", "person-2"]))); assert.deepEqual(two.map(x => x.status).sort(), [200, 400]); let r = two.find(x => x.status === 200); await ready();      // ids as earlier versions made them
    const one = await post("/api/auth", { userId: "person", password: r.j.passwords[0].password }); assert.equal((await post("/api/auth/password", { newPassword: "ivans-own-password" }, { "X-Token": one.j.token })).status, 200);
    const early = path.join(dir, "votes", "early.json"); fs.mkdirSync(path.dirname(early), { recursive: true });
    await stop(); fs.writeFileSync(early, JSON.stringify({ person: { vote: "yes" } })); fs.unlinkSync(path.join(dir, "settings.json")); start(); r = await setup(["Пётр"], ["person"]); assert.equal(JSON.parse(fs.readFileSync(early)).person.name, "", "votes without a name belong to nobody after a new setup"); assert.equal(r.j.passwords.length, 1, "everyone gets a new password"); await ready();
    assert.equal((await post("/api/auth", { userId: "person", password: "ivans-own-password", device: one.j.device })).status, 401); assert.equal((await post("/api/auth", { userId: "person", password: r.j.passwords[0].password })).j.user.name, "Пётр");
    // Votes: Иван's don't become Пётр's
    const V = path.join(dir, "votes"); fs.mkdirSync(V, { recursive: true }); const { nameVotes } = require("../accounts"), vf = path.join(V, "a.json"); fs.writeFileSync(vf, JSON.stringify({ person: { vote: "yes" }, other: { vote: "no", name: "X" } })); nameVotes(V, () => "Иван");
    assert.deepEqual(JSON.parse(fs.readFileSync(vf)), { person: { vote: "yes", name: "Иван" }, other: { vote: "no", name: "X" } });
    // The same when settings.json is edited by hand
    await stop(); const f = path.join(dir, "settings.json"), s = JSON.parse(fs.readFileSync(f)); s.people[0].name = "Анна"; fs.writeFileSync(f, JSON.stringify(s)); log = ""; start(); await ready();
    assert.equal((await post("/api/auth", { userId: "person", password: r.j.passwords[0].password })).status, 401); assert.match(log, /Анна: \S+/);
    await stop(); log = ""; start(); await ready(); assert(!/Анна: \S+/.test(log), "and only once");
    // Upgrading: whoever has a password keeps it, and one left behind by a removed person doesn't open the account of the next holder of the id
    await stop(); const cf = path.join(dir, "config.json"), c = JSON.parse(fs.readFileSync(cf)); delete c.owners; c.passwords.robin = c.passwords.person; fs.writeFileSync(cf, JSON.stringify(c)); log = ""; start(); await ready(); assert(!/Анна: \S+/.test(log));
    await stop(); const s2 = JSON.parse(fs.readFileSync(f)); s2.people.push({ id: "robin", name: "Roberta" }); fs.writeFileSync(f, JSON.stringify(s2)); log = ""; start(); await ready(); assert.match(log, /Roberta: \S+/);
  } finally { if (child) child.kill(); chain.close(); chain.closeAllConnections(); await wait(200); fs.rmSync(dir, { recursive: true, force: true }); }
}
twice().then(() => { console.log("setup checks passed"); process.exit(0); }, e => { console.error(e); process.exit(1); });
