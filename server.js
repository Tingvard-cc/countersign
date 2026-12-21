/**
 * Countersign — server ("Reasoned. Agreed. Signed.")
 * Zero npm dependencies — pure Node.js built-ins.
 *
 * Local:  node server.js   →  http://localhost:3456
 * Render: DATA_DIR env var → persistent disk mount path
 *         IPFS uploads go to every provider configured (two providers = two copies):
 *         FILEBASE_KEY / FILEBASE_SECRET / FILEBASE_BUCKET → Filebase free plan, IPFS bucket (S3 API)
 *         FILEBASE_ENDPOINT → optional, default https://s3.filebase.io
 *         PINATA_JWT        → Pinata API key JWT (scope org:files:write)
 *         PINATA_UPLOAD_URL → optional, default https://uploads.pinata.cloud/v3/files
 */

// First run: without settings.json, serve only the setup page (setup.js). Once it is saved,
// reload this file's modules and start the tool in the same process.
if (!require("./settings").settings) {
  require("./setup").start(process.env.PORT || 3456, () => {
    for (const k of Object.keys(require.cache)) if (k.startsWith(__dirname) && !k.includes("node_modules")) delete require.cache[k];
    require(__filename);
  });
  return;
}

const http    = require("http");
const https   = require("https");
const { buildPackage, buildBatch, chainState, hotCredential } = require("./votepackage");
const ns = require("./nativescript");
const { buildVoteTransaction, parseWitness, verifySignature, assemble, evaluate, inputsUnspent, submitTx, txOnChain, txInputs } = require("./votetx");
const { loadWallet } = require("./feewallet");
const { settings: SETTINGS, txUrl } = require("./settings");
const NAME = SETTINGS.name;
const fs      = require("fs");
const path    = require("path");
const { URL } = require("url");
const crypto  = require("crypto");

const PORT = process.env.PORT || 3456;

const BASE      = process.env.DATA_DIR || path.join(__dirname, "data");
const HTML      = path.join(__dirname, "countersign.html");
const JSON_DIR     = path.join(BASE, "json");
const DONE_DIR     = path.join(BASE, "json", "ferdig");   // legacy — kept for existing files
const MD_DIR       = path.join(BASE, "markdown");
const VOTES_DIR    = path.join(BASE, "votes");
const VERSIONS_DIR = path.join(BASE, "versions");
const ARCHIVE_DIR  = path.join(BASE, "archive");
const COMMENTS_DIR = path.join(BASE, "comments");
const STATUS_DIR   = path.join(BASE, "status");
const CONFIG_FILE  = path.join(BASE, "config.json");
const VOTE_FILE    = path.join(BASE, "vote.json");   // the vote being signed, if any

const KOIOS_HOSTS = { mainnet: "api.koios.rest", preprod: "preprod.koios.rest" };

// ── Members ───────────────────────────────────────────────────────────────────
const MEMBERS = SETTINGS.people;   // from settings.json

// ── In-memory sessions: token → { id, name, admin } ──────────────────────────
const sessions = new Map();

// ── Ensure dirs ───────────────────────────────────────────────────────────────
[JSON_DIR, DONE_DIR, MD_DIR, VOTES_DIR, VERSIONS_DIR, ARCHIVE_DIR, COMMENTS_DIR, STATUS_DIR].forEach(d => fs.mkdirSync(d, { recursive: true }));

// ── Seed persistent disk on first boot ────────────────────────────────────────
if (process.env.DATA_DIR) {
  const SEED_DIR = path.join(__dirname, "data", "markdown");
  if (fs.existsSync(SEED_DIR)) {
    fs.readdirSync(SEED_DIR).filter(f => f.endsWith(".md")).forEach(f => {
      const dest = path.join(MD_DIR, f);
      if (!fs.existsSync(dest)) { fs.copyFileSync(path.join(SEED_DIR, f), dest); console.log(`  Seeded: ${f}`); }
    });
  }
}

// ── Config ────────────────────────────────────────────────────────────────────
function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8")); } catch {}
  delete cfg.blockfrostKey;  // Blockfrost IPFS closed 30 Dec 2026; key now only from the environment
  if (!cfg.signatureCid) cfg.signatureCid = process.env.SIGNATURE_CID || SETTINGS.signatureCid || "";
  return cfg;
}
function saveConfig(data) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(data, null, 2), "utf-8");
}

// Per-member password: config.json passwords.<id> (scrypt hash) → settings.defaultPassword until changed.
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${crypto.scryptSync(String(pw), salt, 32).toString("hex")}`;
}
function sameText(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
function checkMemberPassword(id, pw) {
  let stored = null;
  try { stored = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8")).passwords?.[id] || null; } catch {}
  if (!stored) return sameText(pw, SETTINGS.defaultPassword);
  if (stored.startsWith("scrypt$")) {
    const [, salt, hash] = stored.split("$");
    return crypto.timingSafeEqual(crypto.scryptSync(String(pw), Buffer.from(salt, "hex"), 32), Buffer.from(hash, "hex"));
  }
  const ok = sameText(pw, stored);                  // a password saved in plain text by an older version
  if (ok) setMemberPassword(id, pw);                // … is replaced by its hash at the next login
  return ok;
}
// pw === null: back to the starting password.
function setMemberPassword(id, pw) {
  const cfg = loadConfig();
  if (!cfg.passwords) cfg.passwords = {};
  cfg.passwords[id] = pw === null ? undefined : hashPassword(pw);   // undefined is left out when saved
  saveConfig(cfg);
}
// Password guessing: 5 failed logins for one name within 15 minutes block that name for the rest of the
// 15 minutes; more than 30 failures a minute across all names pause every login for a minute. Each failure
// also waits a second before answering.
const MIN_PASSWORD = 10;
const loginFails = new Map();
let recentFails = [];
function loginBlocked(id) {
  const now = Date.now();
  recentFails = recentFails.filter(t => now - t < 60e3);
  if (recentFails.length >= 30) return "Too many failed logins on this server just now. Wait a minute and try again.";
  const f = (loginFails.get(id) || []).filter(t => now - t < 15 * 60e3);
  loginFails.set(id, f);
  if (f.length >= 5) return `Too many failed attempts for this name. Try again in ${Math.ceil((f[0] + 15 * 60e3 - now) / 60e3)} minutes, or ask an administrator to reset your password.`;
  return null;
}
function loginFailed(id) { const now = Date.now(); loginFails.set(id, [...(loginFails.get(id) || []), now]); recentFails.push(now); }

// An archive entry's name: letters, digits, "-", "_" and "." only, and never "." or "..".
const safeSlug = s => { s = String(s || ""); return /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(s) && !/^\.+$/.test(s) ? s : null; };

// ── Votes helpers ─────────────────────────────────────────────────────────────
function votesPath(mdFilename) {
  const base = path.basename(mdFilename).replace(/\.md$/i, "");
  return path.join(VOTES_DIR, base + ".json");
}
function loadVotes(mdFilename) {
  try { return JSON.parse(fs.readFileSync(votesPath(mdFilename), "utf-8")); } catch { return {}; }
}
function saveVotes(mdFilename, votes) {
  fs.writeFileSync(votesPath(mdFilename), JSON.stringify(votes, null, 2), "utf-8");
}

// ── Version history helpers ───────────────────────────────────────────────────
function versionDir(mdFilename) {
  return path.join(VERSIONS_DIR, path.basename(mdFilename).replace(/\.md$/i, ""));
}
function saveVersion(mdFilename, content, userId, userName) {
  const dir = versionDir(mdFilename);
  fs.mkdirSync(dir, { recursive: true });
  const existing = fs.readdirSync(dir)
    .filter(f => /^\d+\.json$/.test(f))
    .map(f => parseInt(f, 10))
    .sort((a, b) => a - b);
  const nextV = existing.length > 0 ? existing[existing.length - 1] + 1 : 1;
  // Avoid duplicate: skip save if content identical to last version
  if (existing.length > 0) {
    try {
      const last = JSON.parse(fs.readFileSync(path.join(dir, String(existing[existing.length-1]).padStart(4,"0")+".json"), "utf-8"));
      if (last.content === content) return last.v;
    } catch {}
  }
  fs.writeFileSync(
    path.join(dir, String(nextV).padStart(4, "0") + ".json"),
    JSON.stringify({ v: nextV, timestamp: new Date().toISOString(), userId, userName, content }, null, 2),
    "utf-8"
  );
  return nextV;
}
function listVersions(mdFilename) {
  try {
    const dir = versionDir(mdFilename);
    return fs.readdirSync(dir)
      .filter(f => /^\d+\.json$/.test(f))
      .sort().reverse()
      .map(f => {
        const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
        return { v: d.v, timestamp: d.timestamp, userId: d.userId, userName: d.userName };
      });
  } catch { return []; }
}
function getVersion(mdFilename, v) {
  try {
    const f = path.join(versionDir(mdFilename), String(v).padStart(4, "0") + ".json");
    return JSON.parse(fs.readFileSync(f, "utf-8"));
  } catch { return null; }
}

// ── Comment helpers ───────────────────────────────────────────────────────────
function commentsPath(mdFilename) {
  return path.join(COMMENTS_DIR, path.basename(mdFilename).replace(/\.md$/i, "") + ".json");
}
function loadComments(mdFilename) {
  try { return JSON.parse(fs.readFileSync(commentsPath(mdFilename), "utf-8")); } catch { return []; }
}
function addComment(mdFilename, userId, userName, text) {
  const list = loadComments(mdFilename);
  const c = { id: crypto.randomBytes(4).toString("hex"), userId, userName, text: text.trim(), timestamp: new Date().toISOString() };
  list.push(c);
  fs.writeFileSync(commentsPath(mdFilename), JSON.stringify(list, null, 2));
  return c;
}

// ── Status helpers ────────────────────────────────────────────────────────────
const VALID_STATUSES = ["draft", "review", "approved"];
function statusPath(mdFilename) {
  return path.join(STATUS_DIR, path.basename(mdFilename).replace(/\.md$/i, "") + ".json");
}
function loadStatus(mdFilename) {
  try { return JSON.parse(fs.readFileSync(statusPath(mdFilename), "utf-8")); } catch { return { status: "draft" }; }
}
function saveStatus(mdFilename, status, userId, userName) {
  fs.writeFileSync(statusPath(mdFilename), JSON.stringify({ status, updatedAt: new Date().toISOString(), userId, userName }, null, 2));
}

// ── Archive helpers ───────────────────────────────────────────────────────────
function archiveEntry(jsonFile, cid) {
  // jsonFile = basename like "rationale-gov_action1xxx.json"
  const slug    = path.basename(jsonFile, ".json");
  const entryDir = path.join(ARCHIVE_DIR, slug);
  fs.mkdirSync(entryDir, { recursive: true });

  // Move JSON
  const jsonSrc = path.join(JSON_DIR, jsonFile);
  if (fs.existsSync(jsonSrc)) fs.renameSync(jsonSrc, path.join(entryDir, "rationale.json"));

  // Read sidecar for markdown filename
  const metaSrc = path.join(JSON_DIR, slug + ".meta.json");
  let markdownFile = null;
  try {
    const m = JSON.parse(fs.readFileSync(metaSrc, "utf-8"));
    markdownFile = m.markdownFile || null;
    fs.unlinkSync(metaSrc);
  } catch {}

  // Move markdown
  if (markdownFile) {
    const mdSrc = path.join(MD_DIR, path.basename(markdownFile));
    if (fs.existsSync(mdSrc)) fs.renameSync(mdSrc, path.join(entryDir, "rationale.md"));
  }

  // Write archive metadata
  fs.writeFileSync(path.join(entryDir, "meta.json"), JSON.stringify({
    slug, originalJsonFile: jsonFile, originalMarkdownFile: markdownFile,
    cid: `ipfs://${cid}`, archivedAt: new Date().toISOString()
  }, null, 2));

  return slug;
}

function listArchive() {
  try {
    return fs.readdirSync(ARCHIVE_DIR)
      .filter(d => {
        try { return fs.statSync(path.join(ARCHIVE_DIR, d)).isDirectory(); } catch { return false; }
      })
      .map(d => {
        try { return JSON.parse(fs.readFileSync(path.join(ARCHIVE_DIR, d, "meta.json"), "utf-8")); }
        catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => new Date(b.archivedAt) - new Date(a.archivedAt));
  } catch { return []; }
}

function restoreArchiveEntry(slug) {
  const entryDir = path.join(ARCHIVE_DIR, slug);
  const meta = JSON.parse(fs.readFileSync(path.join(entryDir, "meta.json"), "utf-8"));

  // Restore JSON
  const jsonDest = path.join(JSON_DIR, path.basename(meta.originalJsonFile));
  const jsonSrc  = path.join(entryDir, "rationale.json");
  if (fs.existsSync(jsonSrc)) fs.renameSync(jsonSrc, jsonDest);

  // Restore markdown
  if (meta.originalMarkdownFile) {
    const mdSrc  = path.join(entryDir, "rationale.md");
    const mdDest = path.join(MD_DIR, path.basename(meta.originalMarkdownFile));
    if (fs.existsSync(mdSrc)) fs.renameSync(mdSrc, mdDest);
  }

  // Remove archive entry folder
  try { fs.rmSync(entryDir, { recursive: true }); } catch {}
  return meta;
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function koiosFetch(host, pathAndQuery) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { hostname: host, path: pathAndQuery, method: "GET",
        headers: { Accept: "application/json", "User-Agent": "countersign/1.0" } },
      res => { let b = ""; res.on("data", c => b += c); res.on("end", () => resolve({ status: res.statusCode, body: b })); }
    );
    req.on("error", reject); req.end();
  });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = ""; req.on("data", c => d += c); req.on("end", () => resolve(d)); req.on("error", reject);
  });
}
function json(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(obj));
}
function getSession(token) { return sessions.get(token) || null; }

// ── Casting the member's vote ───────────────────────────────────────────────────
// Who holds which voting key: keyHash per person in settings.json, or the environment setting
// SIGNERS (older name TINGVARD_SIGNERS) = "id=<key hash>,id=<…>". Without either, members pick their key hash themselves.
function signerMap() {
  const m = {};
  MEMBERS.forEach(p => { if (p.keyHash) m[p.id] = p.keyHash.toLowerCase(); });
  String(process.env.SIGNERS || process.env.TINGVARD_SIGNERS || "").split(",").forEach(p => {
    const [id, h] = p.split("=").map(x => (x || "").trim().toLowerCase());
    if (id && /^[0-9a-f]{56}$/.test(h)) m[id] = h;
  });
  return m;
}
const nameOfKey = h => { const e = Object.entries(signerMap()).find(([, k]) => k === h); const m = e && MEMBERS.find(x => x.id === e[0]); return m ? m.name : h.slice(0, 8); };
let feeWallet = null;
const wallet = () => (feeWallet = feeWallet || loadWallet(BASE));
const loadVote = () => (fs.existsSync(VOTE_FILE) ? JSON.parse(fs.readFileSync(VOTE_FILE, "utf-8")) : null);
const saveVote = v => fs.writeFileSync(VOTE_FILE, JSON.stringify(v, null, 2));

async function walletBalance() {
  try {
    const r = await fetch(`${SETTINGS.koios}/address_info`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ _addresses: [wallet().address] }), signal: AbortSignal.timeout(20000) });
    const [a] = await r.json();
    return a ? Number(a.balance) : 0;
  } catch { return null; }
}

// What the page shows. Never includes the wallet key.
function voteView(v, userId) {
  if (!v) return { open: false };
  const w = v.tx ? v.witnesses.filter(x => x.txId === v.tx.txId) : [];
  return {
    open: true, startedAt: v.startedAt, startedBy: v.startedBy, votes: v.labels,
    claims: v.claims.map(c => ({ name: (MEMBERS.find(m => m.id === c.user) || {}).name || c.user, key: c.keyHash.slice(0, 8), mine: c.user === userId, at: c.at })),
    myClaim: v.claims.some(c => c.user === userId),
    tx: v.tx ? { txId: v.tx.txId, fee: v.tx.fee, checks: v.tx.checks, builtAt: v.tx.builtAt,
      signers: v.tx.signers.map(k => ({ name: nameOfKey(k), key: k.slice(0, 8), signed: w.some(x => x.keyHash === k) })) } : null,
    ready: !!(v.tx && v.tx.signers.every(k => w.some(x => x.keyHash === k))),
    submitted: v.submitted || null,
    change: !!v.change,
    required: need(v),
    needText: v.claims.length ? moreNeeded(v) : null,
  };
}

// One vote-file change at a time: claims, witnesses, submit and auto-open each run to the end before the next starts,
// so two people clicking at once can't build two body.json files or submit twice.
let voteQueue = Promise.resolve();
function serial(fn) { const p = voteQueue.then(fn, fn); voteQueue = p.catch(() => {}); return p; }

// How many signatures the vote needs (the voting group's threshold, fixed when the vote opened).
const need = v => v.required != null ? v.required : 2;
// Whether the claimed keys can sign the vote. For a native script that is "the script is satisfied" (time locks are
// assumed met: the transaction's validity interval is set to meet them), which allows sets larger than the smallest.
// For a native script the claimed keys are judged with the validity interval a transaction built now would get.
async function enough(v) {
  if (!v.script) return v.claims.length >= need(v);
  if (!v.claims.length) return false;
  const r = await fetch(`${SETTINGS.koios}/tip`, { signal: AbortSignal.timeout(20000) });
  const { lower, upper } = ns.validity(v.script, Number((await r.json())[0].abs_slot));
  return ns.satisfied(v.script, v.claims.map(c => c.keyHash), lower, upper);
}
const moreNeeded = v => v.script ? "More signers needed." : `${need(v) - v.claims.length} more needed.`;
const firstN = n => n === 1 ? "The first" : `The first ${n}`;   // "The first to click" / "The first 2 to click"

// ── Never the same vote twice ──
// Every submitted transaction is remembered (data/submitted.json) until its inputs are spent. While they are
// unspent it may still reach the chain, so any new vote transaction spends the same inputs: the two conflict and
// at most one is ever accepted. Once they are spent, either it was accepted or something conflicting was.
const SUBMITS_FILE = path.join(BASE, "submitted.json");
const loadSubmits = () => { try { return JSON.parse(fs.readFileSync(SUBMITS_FILE, "utf-8")); } catch { return []; } };
const saveSubmits = l => fs.writeFileSync(SUBMITS_FILE, JSON.stringify(l, null, 2));
async function openSubmits() {                       // the remembered transactions that could still be accepted
  const list = loadSubmits();
  if (!list.length) return [];
  const open = [];
  for (const x of list) if ((await inputsUnspent(x.txCbor)).ok && !(await txOnChain(x.txId))) open.push(x);
  if (open.length !== list.length) saveSubmits(open);
  return open;
}

// Build body.json for those who claimed. The fee is paid by the tool's wallet.
async function buildForClaims(v) {
  const hotHex = (await hotCredential()).hex;
  const signers = v.script ? v.claims.map(c => c.keyHash) : v.claims.slice(0, need(v)).map(c => c.keyHash);
  const mustSpend = [...new Set((await openSubmits()).flatMap(x => x.inputs))];
  const t = await buildVoteTransaction({ votes: v.votes, adminAddress: wallet().address, hotHex, signerSets: [signers], mustSpend });
  if (!t.checks.every(c => c[1])) throw new Error("A safety check failed; nothing was built.");
  const x = t.variants[0];
  v.tx = { signers, txId: x.txId, txCbor: x.txCbor, fee: x.fee, checks: t.checks, builtAt: new Date().toISOString() };
  v.witnesses = [];
}

// ── Discord ───────────────────────────────────────────────────────────────────
// Environment setting DISCORD_WEBHOOK (older name TINGVARD_DISCORD_WEBHOOK) = the channel's webhook URL. Without it, nothing is posted.
// Mentions are switched off so a message can never ping @everyone.
const SITE_URL = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "";
const memberName = id => (MEMBERS.find(m => m.id === id) || {}).name || id;
async function discord(content, file) {
  const hook = process.env.DISCORD_WEBHOOK || process.env.TINGVARD_DISCORD_WEBHOOK;
  if (!hook) return "DISCORD_WEBHOOK is not set on the server.";
  try {
    const payload = { content: String(content).slice(0, 1900), allowed_mentions: { parse: [] } };
    let init;
    if (file) {
      const form = new FormData();
      form.append("payload_json", JSON.stringify(payload));
      form.append("files[0]", new Blob([file.text], { type: "application/json" }), file.name);
      init = { method: "POST", body: form };
    } else init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) };
    const r = await fetch(hook, { ...init, signal: AbortSignal.timeout(20000) });
    if (!r.ok) { const m = `Discord answered HTTP ${r.status} ${(await r.text()).slice(0, 200)}`; console.log("  " + m); return m; }
    return null;
  } catch (e) { console.log(`  Discord: ${e.message}`); return `Could not reach Discord: ${e.message}`; }
}
const voteList = v => v.labels.map(l => `• ${l.vote}: \`${l.govActionId}\``).join("\n");
const bodyFile = v => ({ name: "body.json", text: JSON.stringify({ type: "Tx ConwayEra", description: "Ledger Cddl Format", cborHex: v.tx.txCbor }, null, 4) + "\n" });
let lowWarnedAt = 0;
async function warnIfLow() {
  const b = await walletBalance();
  if (b != null && b < 5e6 && Date.now() - lowWarnedAt > 24 * 3600e3) {
    lowWarnedAt = Date.now();
    await discord(`⛽ Countersign's fee wallet is low: ${(b / 1e6).toFixed(2)} ada. Please top it up (at least 5 ada in one payment):\n\`${wallet().address}\``);
  }
}

// Open a vote for every uploaded rationale awaiting the member's vote. Returns the vote, or throws.
// change: the slug of one uploaded rationale whose action the member has already voted on; the new vote replaces the old.
async function startVote(by, change) {
  let entries = listArchive().map(m => {
    try { return { slug: m.slug, cid: m.cid, bytes: fs.readFileSync(path.join(ARCHIVE_DIR, m.slug, "rationale.json")) }; }
    catch { return null; }
  }).filter(Boolean);
  if (change) entries = entries.filter(e => e.slug === change);
  if (change && !entries.length) throw new Error("That rationale is not in the archive.");
  const batch = await buildBatch(entries, MEMBERS.length, { allowVoted: !!change });
  if (change && !batch.pkgs.length) throw new Error("That action is no longer open for voting.");
  if (change && !batch.pkgs[0].replaces) throw new Error(`${NAME} has not voted on this action yet: use Start a vote instead.`);
  if (!batch.pkgs.length) throw new Error("Nothing pending: every uploaded rationale for an open action has been voted on.");
  if (!batch.ready) throw new Error("Fix these first: " + batch.problems.join("; "));
  const FLAG = { "--yes": "yes", "--no": "no", "--abstain": "abstain" };
  return { startedAt: new Date().toISOString(), startedBy: by,
    votes: batch.pkgs.map(p => ({ txId: p.item.txId, index: p.item.index, vote: FLAG[p.item.flag], url: p.item.url, hash: p.item.hash })),
    labels: batch.pkgs.map(p => ({ govActionId: p.govActionId, vote: p.vote })),
    claims: [], tx: null, witnesses: [], submitted: null, change: !!change,
    required: batch.group && batch.group.threshold != null ? batch.group.threshold : 2,
    keys: (batch.group && batch.group.keyHashes) || null,        // who may claim
    script: (batch.group && batch.group.script) || null };      // native script: claims run until it is satisfied
}

// After an upload: open the vote, or add to one nobody has started signing yet. Returns a line for the log.
function autoVote() { return serial(autoVoteNow); }
async function autoVoteNow() {
  const v = loadVote();
  if (v && !v.submitted && v.change) return "A vote change is open; the new rationale goes in the next vote.";
  if (v && !v.submitted && v.tx) {
    await discord(`📥 A rationale was uploaded while ${v.claims.map(c => memberName(c.user)).join(" and ")} are signing. It will go in the next vote.`);
    return "A vote is already being signed; the new rationale goes in the next vote.";
  }
  let nv;
  try { nv = await startVote("auto"); }
  catch (e) {
    if (/^Nothing pending/.test(e.message)) return "No vote opened: " + e.message;
    await discord(`⚠️ Rationale uploaded, but the vote could not be opened: ${e.message}`);
    return "Vote not opened: " + e.message;
  }
  if (v && !v.submitted) {
    nv.claims = v.claims.filter(c => !nv.keys || nv.keys.includes(c.keyHash));   // keep those who already volunteered
    if (JSON.stringify(nv.labels) === JSON.stringify(v.labels)) return "The vote is already open for signing.";
  }
  saveVote(nv);
  await discord(`🗳 **Vote ready to sign** (${nv.labels.length}):\n${voteList(nv)}\n${firstN(need(nv))} to click **I'll sign** in Countersign sign it${SITE_URL ? `: ${SITE_URL}` : "."}`);
  warnIfLow();
  return `Vote opened for signing (${nv.labels.length}). ${firstN(need(nv))} to click "I'll sign" sign it.`;
}
function pendingFiles() {
  try {
    return fs.readdirSync(JSON_DIR)
      .filter(f => f.endsWith(".json") && !f.endsWith(".meta.json") && !f.startsWith("."))
      .map(f => ({ name: f, path: path.join(JSON_DIR, f) }));
  } catch { return []; }
}

// ── IPFS upload (Pinata, public network) ─────────────────────────────────────
const PINATA_UPLOAD_URL = process.env.PINATA_UPLOAD_URL || "https://uploads.pinata.cloud/v3/files";
const FILEBASE_ENDPOINT = (process.env.FILEBASE_ENDPOINT || "https://s3.filebase.io").replace(/\/+$/, "");
function filebaseSet() { return !!(process.env.FILEBASE_KEY && process.env.FILEBASE_SECRET && process.env.FILEBASE_BUCKET); }
function ipfsKey() { return !!SETTINGS.localIpfs || filebaseSet() || !!process.env.PINATA_JWT; }
// cid_version v0: the same CID scheme Blockfrost used.
function pinataAdd(filePath) {
  return new Promise((resolve, reject) => {
    const key = process.env.PINATA_JWT;
    if (!key) { reject(new Error("No IPFS provider is configured on the server (FILEBASE_* or PINATA_JWT)")); return; }
    const fileContent = fs.readFileSync(filePath);
    const filename    = path.basename(filePath).replace(/"/g, "");
    const boundary    = `----RGBoundary${crypto.randomBytes(12).toString("hex")}`;
    const field = (n, v) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`);
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const foot = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = Buffer.concat([field("network", "public"), field("cid_version", "v0"), field("name", filename), head, fileContent, foot]);
    const u = new URL(PINATA_UPLOAD_URL);
    const req = (u.protocol === "http:" ? http : https).request({
      hostname: u.hostname, port: u.port || (u.protocol === "http:" ? 80 : 443), path: u.pathname + u.search, method: "POST",
      headers: { "Authorization": `Bearer ${key}`, "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length, "User-Agent": "countersign/1.0" }
    }, res => {
      let data = ""; res.on("data", c => data += c);
      res.on("end", () => {
        if (res.statusCode !== 200) { reject(new Error(`Pinata HTTP ${res.statusCode}: ${data.slice(0,300)}`)); return; }
        try {
          const cid = JSON.parse(data).data.cid;
          if (!cid) throw new Error("no cid");
          resolve(cid);
        } catch (e) { reject(new Error(`Unexpected Pinata response: ${data.slice(0,200)}`)); }
      });
    });
    req.on("error", reject); req.write(body); req.end();
  });
}

// AWS Signature Version 4 (Filebase uses the S3 scheme). Checked against AWS's published example.
function sigv4Headers(method, urlStr, payload, key, secret, now = new Date(), extra = {}) {
  const u = new URL(urlStr);
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8), region = "us-east-1", service = "s3";
  const sha = b => crypto.createHash("sha256").update(b).digest("hex");
  const hm  = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
  const payloadHash = sha(payload);
  const headers = { host: u.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v;
  const names = Object.keys(headers).sort();
  const canonical = [method, u.pathname, u.search.replace(/^\?/, ""),
    names.map(n => `${n}:${String(headers[n]).trim()}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonical)].join("\n");
  let k = hm("AWS4" + secret, day); k = hm(k, region); k = hm(k, service); k = hm(k, "aws4_request");
  const sig = crypto.createHmac("sha256", k).update(toSign).digest("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}`;
  return headers;
}
function filebaseAdd(filePath) {
  return new Promise((resolve, reject) => {
    const data = fs.readFileSync(filePath);
    const objectName = encodeURIComponent(path.basename(filePath));
    const urlStr = `${FILEBASE_ENDPOINT}/${encodeURIComponent(process.env.FILEBASE_BUCKET)}/${objectName}`;
    const headers = sigv4Headers("PUT", urlStr, data, process.env.FILEBASE_KEY, process.env.FILEBASE_SECRET);
    const u = new URL(urlStr);
    delete headers.host;
    headers["Content-Length"] = data.length; headers["User-Agent"] = "countersign/1.0";
    const req = (u.protocol === "http:" ? http : https).request({
      hostname: u.hostname, port: u.port || (u.protocol === "http:" ? 80 : 443), path: u.pathname, method: "PUT", headers
    }, res => {
      let body = ""; res.on("data", c => body += c);
      res.on("end", () => {
        if (res.statusCode !== 200) { reject(new Error(`Filebase HTTP ${res.statusCode}: ${body.slice(0,300)}`)); return; }
        const cid = res.headers["x-amz-meta-cid"];
        cid ? resolve(cid) : reject(new Error("Filebase did not return a CID (is the bucket an IPFS bucket?)"));
      });
    });
    req.on("error", reject); req.write(data); req.end();
  });
}
// Upload to every configured provider; all must agree on the CID.
async function ipfsAdd(filePath) {
  if (SETTINGS.localIpfs) {             // devnet: the Sandbox's local store only
    const r = await fetch(SETTINGS.localIpfs + "/ipfs/add", { method: "POST", body: fs.readFileSync(filePath), signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`Devnet IPFS store: HTTP ${r.status}`);
    return (await r.json()).cid;
  }
  const jobs = [];
  if (filebaseSet()) jobs.push(["Filebase", filebaseAdd(filePath)]);
  if (process.env.PINATA_JWT) jobs.push(["Pinata", pinataAdd(filePath)]);
  if (!jobs.length) throw new Error("No IPFS provider configured (FILEBASE_* or PINATA_JWT)");
  const cids = [];
  for (const [name, job] of jobs) {
    try { cids.push(await job); } catch (e) { throw new Error(`${name}: ${e.message}`); }
  }
  if (new Set(cids).size !== 1) throw new Error(`Providers returned different CIDs: ${cids.join(", ")}`);
  return cids[0];
}

// ── HTTP server ───────────────────────────────────────────────────────────────
http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Serve HTML
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    fs.readFile(HTML, (err, data) => {
      if (err) { res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(data);
    });
    return;
  }

  // Every read needs a login, except the login screen's own calls. The page sends its token as X-Token
  // (or ?token= where a header can't be set, e.g. EventSource).
  if (req.method === "GET" && url.pathname.startsWith("/api/") && !["/api/members", "/api/auth/check", "/api/upload-all"].includes(url.pathname)
      && !getSession(req.headers["x-token"] || url.searchParams.get("token") || "")) {
    json(res, 401, { error: "Not authenticated" }); return;
  }

  // GET /api/members — return member list (no passwords)
  if (req.method === "GET" && url.pathname === "/api/members") {
    json(res, 200, { members: MEMBERS.map(m => ({ id: m.id, name: m.name, admin: m.admin })),
      org: { name: NAME, authorName: SETTINGS.authorName, network: SETTINGS.network, explorer: SETTINGS.explorer, credentialType: SETTINGS.credential.type } });
    return;
  }

  // POST /api/auth — login: { userId, password }
  if (req.method === "POST" && url.pathname === "/api/auth") {
    try {
      const { userId, password } = JSON.parse(await readBody(req));
      const member = MEMBERS.find(m => m.id === userId);
      const blocked = loginBlocked(String(userId));
      if (blocked) { json(res, 429, { ok: false, error: blocked }); return; }
      if (!member || !checkMemberPassword(userId, password)) {
        loginFailed(String(userId));
        await new Promise(r => setTimeout(r, 1000));
        json(res, 401, { ok: false, error: "Incorrect password." }); return;
      }
      loginFails.delete(String(userId));
      const token = crypto.randomBytes(32).toString("hex");
      sessions.set(token, { id: member.id, name: member.name, admin: member.admin });
      json(res, 200, { ok: true, token, user: { id: member.id, name: member.name, admin: member.admin } });
    } catch (e) { json(res, 400, { ok: false }); }
    return;
  }

  // GET /api/auth/check?token=xxx
  if (req.method === "GET" && url.pathname === "/api/auth/check") {
    const session = getSession(url.searchParams.get("token") || "");
    if (session) json(res, 200, { ok: true, user: session });
    else json(res, 200, { ok: false });
    return;
  }

  // POST /api/auth/password — change own password { token, newPassword }
  if (req.method === "POST" && url.pathname === "/api/auth/password") {
    try {
      const { token, newPassword } = JSON.parse(await readBody(req));
      const session = getSession(token);
      if (!session) { json(res, 401, { error: "Not authenticated" }); return; }
      if (!newPassword || String(newPassword).length < MIN_PASSWORD) { json(res, 400, { error: `Use at least ${MIN_PASSWORD} characters.` }); return; }
      if (newPassword === SETTINGS.defaultPassword) { json(res, 400, { error: "Choose a password other than the starting password." }); return; }
      setMemberPassword(session.id, newPassword);
      json(res, 200, { ok: true });
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  // POST /api/auth/reset-password — admin resets any member's password to settings.defaultPassword
  if (req.method === "POST" && url.pathname === "/api/auth/reset-password") {
    try {
      const { token, targetUserId } = JSON.parse(await readBody(req));
      const session = getSession(token);
      if (!session) { json(res, 401, { error: "Not authenticated" }); return; }
      if (!session.admin) { json(res, 403, { error: "Admin only" }); return; }
      if (!MEMBERS.find(m => m.id === targetUserId)) { json(res, 400, { error: "Unknown user" }); return; }
      setMemberPassword(targetUserId, null);       // back to the starting password
      loginFails.delete(String(targetUserId));     // and the person can log in at once
      json(res, 200, { ok: true });
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  // GET /api/votes?file=xxx — get all votes for a rationale
  if (req.method === "GET" && url.pathname === "/api/votes") {
    const file = url.searchParams.get("file") || "";
    if (!file) { json(res, 400, { error: "file required" }); return; }
    json(res, 200, { votes: loadVotes(file) });
    return;
  }

  // POST /api/vote — cast/update a vote { token, file, vote, targetUserId? }
  if (req.method === "POST" && url.pathname === "/api/vote") {
    try {
      const { token, file, vote, targetUserId } = JSON.parse(await readBody(req));
      const session = getSession(token);
      if (!session) { json(res, 401, { error: "Not authenticated" }); return; }
      const target = targetUserId || session.id;
      if (target !== session.id && !session.admin) { json(res, 403, { error: "Not authorised" }); return; }
      if (!MEMBERS.find(m => m.id === target)) { json(res, 400, { error: "Unknown user" }); return; }
      const valid = ["yes", "no", "abstain", "against", null];
      if (!valid.includes(vote)) { json(res, 400, { error: "Invalid vote value" }); return; }
      if (!file) { json(res, 400, { error: "file required" }); return; }
      const votes = loadVotes(file);
      if (vote === null) delete votes[target];
      else votes[target] = vote;
      saveVotes(file, votes);
      json(res, 200, { ok: true, votes });
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  // GET /api/config
  if (req.method === "GET" && url.pathname === "/api/config") {
    const cfg = loadConfig();
    json(res, 200, { ipfsKeySet: !!ipfsKey(), signatureCid: cfg.signatureCid || "" });
    return;
  }

  // POST /api/upload-signature — admin only
  // Body: { token, filename, dataUrl }  → upload image to IPFS, store CID
  //       { token, clear: true }        → remove stored CID
  if (req.method === "POST" && url.pathname === "/api/upload-signature") {
    try {
      const body = JSON.parse(await readBody(req));
      const session = getSession(body.token);
      if (!session)       { json(res, 401, { error: "Not authenticated" }); return; }
      if (!session.admin) { json(res, 403, { error: "Admin only" }); return; }
      const cfg = loadConfig();
      if (body.clear) {
        delete cfg.signatureCid;
        saveConfig(cfg);
        json(res, 200, { ok: true });
        return;
      }
      if (!body.dataUrl || !body.filename) { json(res, 400, { error: "filename and dataUrl required" }); return; }
      if (!ipfsKey()) { json(res, 400, { error: "No IPFS provider is configured on the server (FILEBASE_* or PINATA_JWT)" }); return; }
      const b64match = body.dataUrl.match(/^data:[^;]+;base64,(.+)$/s);
      if (!b64match) { json(res, 400, { error: "Invalid data URL" }); return; }
      const buffer  = Buffer.from(b64match[1], "base64");
      const ext     = path.extname(body.filename) || ".png";
      const tmpPath = path.join(BASE, `.sig-tmp-${Date.now()}${ext}`);
      fs.writeFileSync(tmpPath, buffer);
      try {
        const cid = await ipfsAdd(tmpPath);
        cfg.signatureCid = cid;
        saveConfig(cfg);
        json(res, 200, { ok: true, cid });
      } finally {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  // POST /api/config
  if (req.method === "POST" && url.pathname === "/api/config") {
    try {
      const body = JSON.parse(await readBody(req));
      const cfg  = loadConfig();
      json(res, 400, { error: "IPFS keys are set with environment variables (FILEBASE_* or PINATA_JWT)" });
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  // POST /api/save-json
  if (req.method === "POST" && url.pathname === "/api/save-json") {
    try {
      const { filename, content, markdownFile, token } = JSON.parse(await readBody(req));
      if (!getSession(token)) { json(res, 401, { error: "Not authenticated" }); return; }
      if (!filename || !content) { json(res, 400, { error: "filename and content required" }); return; }
      const safe = path.basename(filename).replace(/[^a-z0-9_\-\.]/gi, "_");
      fs.writeFileSync(path.join(JSON_DIR, safe), JSON.stringify(content, null, 2), "utf-8");
      // Sidecar: remember which markdown this JSON came from
      const slug = path.basename(safe, ".json");
      fs.writeFileSync(path.join(JSON_DIR, slug + ".meta.json"),
        JSON.stringify({ markdownFile: markdownFile ? path.basename(String(markdownFile)) : null, savedAt: new Date().toISOString() }));
      json(res, 200, { ok: true, filename: safe });
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  // GET /api/pending
  if (req.method === "GET" && url.pathname === "/api/pending") {
    json(res, 200, { files: pendingFiles().map(f => f.name) });
    return;
  }

  // GET /api/markdowns
  if (req.method === "GET" && url.pathname === "/api/markdowns") {
    try {
      const files = fs.readdirSync(MD_DIR).filter(f => f.endsWith(".md") && !f.startsWith(".")).sort();
      const statuses = {};
      files.forEach(f => { statuses[f] = loadStatus(f).status || "draft"; });
      // pending: the draft's action is still open and the member has not voted on it (or it has no action ID yet).
      // If the chain cannot be read, every draft counts as pending so nothing is hidden by mistake.
      const pending = {};
      let state = null;
      try { state = await chainState(); } catch {}
      files.forEach(f => {
        let id = "";
        try { id = (/^govActionId:\s*(\S+)/m.exec(fs.readFileSync(path.join(MD_DIR, f), "utf-8")) || [])[1] || ""; } catch {}
        pending[f] = !state || !id.startsWith("gov_action1") || (state.open.has(id) && !state.voted.has(id));
      });
      json(res, 200, { files, statuses, pending });
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  // GET /api/comments?file=xxx.md
  if (req.method === "GET" && url.pathname === "/api/comments") {
    const file = url.searchParams.get("file");
    if (!file) { json(res, 400, { error: "file required" }); return; }
    json(res, 200, { comments: loadComments(path.basename(file)) });
    return;
  }

  // POST /api/comments — add a comment
  if (req.method === "POST" && url.pathname === "/api/comments") {
    try {
      const { token, file, text } = JSON.parse(await readBody(req));
      const session = getSession(token);
      if (!session) { json(res, 401, { error: "Not authenticated" }); return; }
      if (!file || !text || !text.trim()) { json(res, 400, { error: "file and text required" }); return; }
      const comment = addComment(path.basename(file), session.id, session.name, text);
      json(res, 200, { ok: true, comment });
    } catch(e) { json(res, 500, { error: e.message }); }
    return;
  }

  // GET /api/status?file=xxx.md
  if (req.method === "GET" && url.pathname === "/api/status") {
    const file = url.searchParams.get("file");
    if (!file) { json(res, 400, { error: "file required" }); return; }
    json(res, 200, loadStatus(path.basename(file)));
    return;
  }

  // POST /api/status — set draft status
  if (req.method === "POST" && url.pathname === "/api/status") {
    try {
      const { token, file, status } = JSON.parse(await readBody(req));
      const session = getSession(token);
      if (!session) { json(res, 401, { error: "Not authenticated" }); return; }
      if (!file || !VALID_STATUSES.includes(status)) { json(res, 400, { error: "file and valid status required" }); return; }
      saveStatus(path.basename(file), status, session.id, session.name);
      json(res, 200, { ok: true });
    } catch(e) { json(res, 500, { error: e.message }); }
    return;
  }

  // GET /api/markdown?file=xxx
  if (req.method === "GET" && url.pathname === "/api/markdown") {
    const file = path.basename(url.searchParams.get("file") || "");
    if (!file || !file.endsWith(".md")) { json(res, 400, { error: "Invalid filename" }); return; }
    try {
      const content = fs.readFileSync(path.join(MD_DIR, file), "utf-8");
      json(res, 200, { filename: file, content });
    } catch { json(res, 404, { error: "File not found" }); }
    return;
  }

  // POST /api/save-markdown
  if (req.method === "POST" && url.pathname === "/api/save-markdown") {
    try {
      const { filename, content, token } = JSON.parse(await readBody(req));
      const session = getSession(token);
      if (!session) { json(res, 401, { error: "Not authenticated" }); return; }
      if (!filename || content === undefined) { json(res, 400, { error: "filename and content required" }); return; }
      let safe = path.basename(filename.trim());
      if (!safe.endsWith(".md")) safe += ".md";
      safe = safe.replace(/[^a-z0-9_\-\.]/gi, "_");
      fs.writeFileSync(path.join(MD_DIR, safe), content, "utf-8");
      const v = saveVersion(safe, content, session.id, session.name);
      json(res, 200, { ok: true, filename: safe, version: v });
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  // GET /api/versions?file=xxx — list versions for a rationale
  if (req.method === "GET" && url.pathname === "/api/versions") {
    const file = path.basename(url.searchParams.get("file") || "");
    if (!file) { json(res, 400, { error: "file required" }); return; }
    json(res, 200, { versions: listVersions(file) });
    return;
  }

  // GET /api/version?file=xxx&v=N — get a specific version's content
  if (req.method === "GET" && url.pathname === "/api/version") {
    const file = path.basename(url.searchParams.get("file") || "");
    const v    = parseInt(url.searchParams.get("v") || "0", 10);
    if (!file || !v) { json(res, 400, { error: "file and v required" }); return; }
    const data = getVersion(file, v);
    if (!data) { json(res, 404, { error: "Version not found" }); return; }
    json(res, 200, data);
    return;
  }

  // DELETE /api/markdown?file=xxx
  if (req.method === "DELETE" && url.pathname === "/api/markdown") {
    if (!getSession(url.searchParams.get("token") || "")) { json(res, 401, { error: "Not authenticated" }); return; }
    const file = path.basename(url.searchParams.get("file") || "");
    if (!file || !file.endsWith(".md")) { json(res, 400, { error: "Invalid filename" }); return; }
    try {
      fs.unlinkSync(path.join(MD_DIR, file));
      try { fs.unlinkSync(votesPath(file)); } catch {} // also delete votes if present
      json(res, 200, { ok: true });
    } catch { json(res, 404, { error: "File not found" }); }
    return;
  }

  // GET /api/upload-all — SSE batch upload
  if (req.method === "GET" && url.pathname === "/api/upload-all") {
    // Refusals go out as a stream too, so the page shows the reason instead of "Connection lost".
    const refuse = msg => {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
      res.end(`event: stop\ndata: ${JSON.stringify(msg)}\n\n`);
    };
    if (!getSession(url.searchParams.get("token") || "")) { refuse("Not logged in. Log in again and retry."); return; }
    const files = pendingFiles();
    if (!ipfsKey()) { refuse("No IPFS provider is configured on the server (FILEBASE_* or PINATA_JWT). Nothing was uploaded."); return; }
    if (files.length === 0) { refuse("No rationales pending. Nothing was uploaded."); return; }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*", "X-Accel-Buffering": "no" });
    const send = (type, data) => { try { res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
    (async () => {
      send("line", `Uploading ${files.length} rationale(s) to IPFS...`);
      send("line", "─".repeat(48));
      const cids = [], succeededPaths = [];
      for (const file of files) {
        send("line", `Uploading ${file.name}…`);
        try {
          const cid = await ipfsAdd(file.path);
          send("line", "Uploaded and pinned ✓"); send("line", `CID: ${cid}`);
          cids.push(cid); succeededPaths.push(file.path);
        } catch (e) { send("err", `Failed: ${e.message}`); }
      }
      succeededPaths.forEach((fp, idx) => {
        try {
          const slug = archiveEntry(path.basename(fp), cids[idx]);
          send("line", `Archived → archive/${slug}/`);
        } catch (e) { send("err", `Could not archive ${path.basename(fp)}: ${e.message}`); }
      });
      send("line", "─".repeat(48));
      if (succeededPaths.length > 0) send("line", `Archived ${succeededPaths.length} rationale(s) with markdown`);
      if (succeededPaths.length > 0) {
        send("line", "Opening the vote for signing…");
        try { send("line", await autoVote()); } catch (e) { send("err", `Vote not opened: ${e.message}`); }
      }
      if (cids.length > 0) {
        send("links", {
          raw:        cids.map(c => `ipfs://${c}`).join(" "),
          ipfsio:     cids.map(c => `https://ipfs.io/ipfs/${c}`).join(" "),
          dweb:       cids.map(c => `https://dweb.link/ipfs/${c}`).join(" "),
        });
      }
      send("done", `Done — ${cids.length} of ${files.length} file(s) uploaded ✓`);
      res.end();
    })().catch(e => { send("err", e.message); res.end(); });
    req.on("close", () => {});
    return;
  }

  // GET /api/archive — list archived entries
  if (req.method === "GET" && url.pathname === "/api/archive") {
    json(res, 200, { entries: listArchive() });
    return;
  }

  // GET /api/vote-package?slug=xxx&token=yyy — checked package for the administrator's vote transaction
  if (req.method === "GET" && url.pathname === "/api/vote-package") {
    if (!getSession(url.searchParams.get("token") || "")) { json(res, 401, { error: "Not authenticated" }); return; }
    const slug = safeSlug(url.searchParams.get("slug"));
    if (!slug) { json(res, 400, { error: "Unknown archive entry." }); return; }
    try {
      const dir = path.join(ARCHIVE_DIR, slug);
      const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf-8"));
      const bytes = fs.readFileSync(path.join(dir, "rationale.json"));
      json(res, 200, await buildPackage(bytes, meta.cid, MEMBERS.length));
    } catch (e) { json(res, 400, { error: e.message }); }
    return;
  }

  // GET /api/vote-batch?token=yyy — one package for every uploaded rationale still awaiting the member's vote
  if (req.method === "GET" && url.pathname === "/api/vote-batch") {
    if (!getSession(url.searchParams.get("token") || "")) { json(res, 401, { error: "Not authenticated" }); return; }
    try {
      const entries = listArchive().map(m => {
        try { return { slug: m.slug, cid: m.cid, bytes: fs.readFileSync(path.join(ARCHIVE_DIR, m.slug, "rationale.json")) }; }
        catch { return null; }
      }).filter(Boolean);
      json(res, 200, await buildBatch(entries, MEMBERS.length));
    } catch (e) { json(res, 400, { error: e.message }); }
    return;
  }

  // POST /api/vote-tx { token, adminAddress } — unsigned vote transaction for every pending vote.
  // One variant per majority of the voting group (the signers are part of the transaction).
  // Built from chain data via Koios and checked by the node; nothing is signed or submitted.
  if (req.method === "POST" && url.pathname === "/api/vote-tx") {
    try {
      const { token, adminAddress } = JSON.parse(await readBody(req));
      if (!getSession(token || "")) { json(res, 401, { error: "Not authenticated" }); return; }
      if (!new RegExp(`^${SETTINGS.addrHrp}1[02-9ac-hj-np-z]{50,}$`).test(String(adminAddress || ""))) { json(res, 400, { error: `Give the administrator's ${SETTINGS.network} address (${SETTINGS.addrHrp}1…).` }); return; }
      const entries = listArchive().map(m => {
        try { return { slug: m.slug, cid: m.cid, bytes: fs.readFileSync(path.join(ARCHIVE_DIR, m.slug, "rationale.json")) }; }
        catch { return null; }
      }).filter(Boolean);
      const batch = await buildBatch(entries, MEMBERS.length);
      if (!batch.pkgs.length) { json(res, 400, { error: "Nothing pending: no uploaded rationale awaits a vote." }); return; }
      if (!batch.ready) { json(res, 400, { error: "Fix the vote package problems first: " + batch.problems.join("; ") }); return; }
      const FLAG = { "--yes": "yes", "--no": "no", "--abstain": "abstain" };
      const votes = batch.pkgs.map(p => ({ txId: p.item.txId, index: p.item.index, vote: FLAG[p.item.flag], url: p.item.url, hash: p.item.hash }));
      const hotHex = (await hotCredential()).hex;
      const t = await buildVoteTransaction({ votes, adminAddress, hotHex });
      json(res, 200, { ...t, votes: batch.pkgs.map(p => ({ govActionId: p.govActionId, vote: p.vote })),
        variants: t.variants.map(v => ({ ...v, envelope: { type: "Tx ConwayEra", description: "Ledger Cddl Format", cborHex: v.txCbor } })) });
    } catch (e) { json(res, 400, { error: e.message }); }
    return;
  }

  // ── Casting the vote: start → two claim ("I'll sign") → body.json → witnesses → submit ──
  if (url.pathname.startsWith("/api/vote/")) {
    let body = {};
    try { body = req.method === "POST" ? JSON.parse(await readBody(req) || "{}") : {}; } catch { json(res, 400, { error: "Bad request" }); return; }
    const token = req.method === "POST" ? body.token : url.searchParams.get("token");
    const s = getSession(token || "");
    if (!s) { json(res, 401, { error: "Not authenticated" }); return; }
    const me = s.id || s.userId;
    const op = url.pathname.slice("/api/vote/".length);
    const run = async () => {
    try {
      let v = loadVote();

      if (req.method === "GET" && op === "status" && v && !v.submitted && (v.attempts || []).length) {
        // A vote whose answer was lost may have arrived since: notice it here.
        const hit = await (async () => { for (const a of v.attempts) if (await txOnChain(a.txId)) return a.txId; return null; })();
        if (hit) await serial(async () => {
          const cur = loadVote();
          if (cur && !cur.submitted) { cur.submitted = { txHash: hit, at: new Date().toISOString(), by: "chain" }; saveVote(cur); v = cur;
            discord(`🚀 **${NAME}'s vote is on-chain**:\n${voteList(cur)}\n${txUrl(hit)}`); }
        });
      }
      if (req.method === "GET" && op === "status") {
        json(res, 200, { ...voteView(v, me), wallet: { address: wallet().address, balance: await walletBalance() },
          namesConfigured: Object.keys(signerMap()).length > 0 });
        return;
      }
      if (req.method === "POST" && op === "discord-test") {
        if (!s.admin) { json(res, 403, { error: "Only the admin can send a test message." }); return; }
        const err = await discord(`👋 Test message from Countersign (sent by ${memberName(me)}). Vote progress will be posted in this channel.`);
        if (err) { json(res, 400, { error: err }); return; }
        json(res, 200, { note: "Sent. Check the Discord channel." });
        return;
      }
      if (req.method === "GET" && op === "body") {
        if (!v || !v.tx) { json(res, 400, { error: `No transaction yet: ${need(v || {})} members must say they will sign.` }); return; }
        json(res, 200, { txId: v.tx.txId, envelope: { type: "Tx ConwayEra", description: "Ledger Cddl Format", cborHex: v.tx.txCbor } });
        return;
      }
      if (req.method !== "POST") { json(res, 404, { error: "Not found" }); return; }

      if (op === "start") {
        if (v && !v.submitted) { json(res, 409, { error: "A vote is already being signed. Cancel it first." }); return; }
        if (body.change && !s.admin) { json(res, 403, { error: `Only the admin can change ${NAME}'s vote.` }); return; }
        if (body.change && !safeSlug(body.change)) { json(res, 400, { error: "Unknown archive entry." }); return; }
        v = await startVote(me, body.change ? safeSlug(body.change) : null);
        saveVote(v);
        json(res, 200, voteView(v, me));
        discord(`${v.change ? "🔁 **Vote CHANGE ready to sign** (replaces ${NAME}'s current vote on-chain)" : "🗳 **Vote ready to sign**"} (${v.labels.length}), opened by ${memberName(me)}:\n${voteList(v)}\n${firstN(need(v))} to click **I'll sign** in Countersign sign it${SITE_URL ? `: ${SITE_URL}` : "."}`);
        warnIfLow();
        return;
      }
      if (!v || v.submitted) { json(res, 400, { error: "No vote is being signed." }); return; }

      if (op === "claim") {
        if (v.claims.some(c => c.user === me)) { json(res, 200, voteView(v, me)); return; }
        if (v.tx) { json(res, 409, { error: "Enough members are already signing." }); return; }
        const keyHash = signerMap()[me] || String(body.keyHash || "").toLowerCase();
        if (!/^[0-9a-f]{56}$/.test(keyHash)) { json(res, 400, { error: "Your voting key is not known to the tool; pick it from the list." }); return; }
        if (v.keys && !v.keys.includes(keyHash)) { json(res, 400, { error: `Key ${keyHash.slice(0, 8)} is not one of ${NAME}'s signing keys on-chain.` }); return; }
        if (v.claims.some(c => c.keyHash === keyHash)) { json(res, 409, { error: "That key is already claimed." }); return; }
        v.claims.push({ user: me, keyHash, at: new Date().toISOString() });
        if (await enough(v)) {
          try { await buildForClaims(v); }
          catch (e) { v.claims.pop(); v.tx = null; saveVote(v); throw e; }      // the claim just made is undone
        }
        saveVote(v);
        json(res, 200, voteView(v, me));
        if (v.tx) discord(`📄 **${v.claims.map(c => memberName(c.user)).join(" and ")}** sign this vote. Here is body.json: sign it in the cold environment and upload your .witness in Countersign.\ntx \`${v.tx.txId}\` · fee ${(v.tx.fee / 1e6).toFixed(2)} ada (paid by the tool)`, bodyFile(v));
        else discord(`✋ ${memberName(me)} will sign. ${moreNeeded(v)}`);
        return;
      }
      if (op === "unclaim") {
        if (!v.claims.some(c => c.user === me)) { json(res, 400, { error: "You have not said you will sign." }); return; }
        const hadTx = !!v.tx;
        v.claims = v.claims.filter(c => c.user !== me);
        v.tx = null; v.witnesses = [];          // body.json named this member; it is void now
        if (v.claims.length && await enough(v)) { try { await buildForClaims(v); } catch { v.tx = null; } }   // the rest can still sign
        saveVote(v);
        json(res, 200, voteView(v, me));
        discord(`↩ ${memberName(me)} stepped back.${hadTx ? " The posted body.json is void; do not sign it." : ""} ${v.tx ? "A new body.json is ready for the remaining signers." : moreNeeded(v)}`);
        return;
      }
      if (op === "witness") {
        if (!v.tx) { json(res, 400, { error: "There is no body.json to sign yet." }); return; }
        let w;
        try { w = parseWitness(String(body.text || "")); } catch (e) { json(res, 400, { error: `${path.basename(String(body.name || "file"))}: ${e.message}` }); return; }
        if (!verifySignature(w.vkey, w.sig, v.tx.txId)) { json(res, 400, { error: "This witness does not sign the current body.json (an older transaction?)." }); return; }
        if (!v.tx.signers.includes(w.keyHash)) { json(res, 400, { error: `Key ${w.keyHash.slice(0, 8)} is not one of the signers of this body.json.` }); return; }
        if (!v.witnesses.some(x => x.txId === v.tx.txId && x.keyHash === w.keyHash))
          v.witnesses.push({ txId: v.tx.txId, keyHash: w.keyHash, vkey: w.vkey.toString("hex"), sig: w.sig.toString("hex"), by: me, at: new Date().toISOString() });
        saveVote(v);
        const view = voteView(v, me);
        json(res, 200, { note: `${nameOfKey(w.keyHash)}'s signature is valid.`, ...view });
        discord(view.ready ? `✅ ${nameOfKey(w.keyHash)}'s signature received. All signatures are in: the vote can be submitted in Countersign.`
                           : `✅ ${nameOfKey(w.keyHash)}'s signature received. Waiting for ${v.tx.signers.length - v.witnesses.filter(x => x.txId === v.tx.txId).length} more.`);
        return;
      }
      if (op === "submit") {
        const view = voteView(v, me);
        if (!view.ready) { json(res, 400, { error: "All signatures are needed first." }); return; }
        const done = async (txHash, note) => {           // record the vote as cast and tell everyone
          v.submitted = { txHash, at: new Date().toISOString(), by: me };
          saveVote(v);
          json(res, 200, { ...voteView(v, me), ...(note ? { note } : {}) });
          discord(`🚀 **${NAME}'s vote is submitted** by ${memberName(me)}:\n${voteList(v)}\n${txUrl(txHash)}`);
          warnIfLow();
        };
        // Submitted before (a timeout, an error after the node took it)? If it is on-chain, it is done.
        for (const id of new Set([v.tx.txId, ...(v.attempts || []).map(a => a.txId)]))
          if ((v.attempts || []).length && await txOnChain(id)) { await done(id, "This vote was already accepted on-chain; it was not sent again."); return; }
        const unspent = await inputsUnspent(v.tx.txCbor);
        if (!unspent.ok) { json(res, 409, { error: "An input of this transaction is already spent, and it is not on-chain itself. Check the explorer for a vote by " + NAME + " first; if there is none, step back and claim again to rebuild body.json." }); return; }
        const ws = v.witnesses.filter(x => x.txId === v.tx.txId)
          .map(x => ({ vkey: Buffer.from(x.vkey, "hex"), sig: Buffer.from(x.sig, "hex"), keyHash: x.keyHash }));
        ws.push(wallet().witness(v.tx.txId));
        const signed = assemble(v.tx.txCbor, ws);
        if (SETTINGS.credential.type === "credential-manager") await evaluate(signed);   // the Plutus scripts must still pass with everything in place
        // Remember it before sending: from here on it may reach the chain whatever answer comes back.
        v.attempts = [...(v.attempts || []), { txId: v.tx.txId, at: new Date().toISOString(), by: me }];
        saveVote(v);
        saveSubmits([...loadSubmits().filter(x => x.txId !== v.tx.txId), { txId: v.tx.txId, inputs: txInputs(v.tx.txCbor), txCbor: v.tx.txCbor, at: new Date().toISOString() }]);
        let txHash;
        try { txHash = await submitTx(signed); }
        catch (e) {
          for (let i = 0; i < 6; i++) {                 // the node may have taken it even though the answer failed
            await new Promise(r => setTimeout(r, 5000));
            if (await txOnChain(v.tx.txId)) { await done(v.tx.txId, "The answer from the network failed, but the vote is on-chain."); return; }
          }
          throw new Error(`${e.message}\n\nThe vote is not on-chain yet. If it arrives later, Countersign will see it. `
            + "Clicking Submit again is safe: it checks the chain first, and the same transaction can never be cast twice. "
            + "If you rebuild body.json instead, the new transaction spends the same input, so only one of them can be accepted.");
        }
        await done(txHash);
        return;
      }
      if (op === "cancel") {
        fs.renameSync(VOTE_FILE, VOTE_FILE.replace(/\.json$/, `.cancelled-${Date.now()}.json`));
        json(res, 200, { open: false });
        discord(`✕ The vote being signed was cancelled by ${memberName(me)}.${v.tx ? " Do not sign the posted body.json." : ""}`);
        return;
      }
      json(res, 404, { error: "Not found" });
    } catch (e) { json(res, 400, { error: e.message }); }
    };
    if (req.method === "GET" || op === "discord-test") await run(); else await serial(run);   // only changes wait their turn
    return;
  }

  // GET /api/archive/file?slug=xxx&file=rationale.md — serve a file from an archive entry
  if (req.method === "GET" && url.pathname === "/api/archive/file") {
    const slug = safeSlug(url.searchParams.get("slug"));
    const file = url.searchParams.get("file") || "";
    if (!slug || !["rationale.md", "rationale.json", "meta.json"].includes(file)) { json(res, 400, { error: "Unknown archive file." }); return; }
    try {
      const content = fs.readFileSync(path.join(ARCHIVE_DIR, slug, file), "utf-8");
      json(res, 200, { content });
    } catch { json(res, 404, { error: "Not found" }); }
    return;
  }

  // POST /api/archive/restore — restore an archived entry back to active
  if (req.method === "POST" && url.pathname === "/api/archive/restore") {
    try {
      const { token, slug } = JSON.parse(await readBody(req));
      const session = getSession(token);
      if (!session) { json(res, 401, { error: "Not authenticated" }); return; }
      if (!safeSlug(slug)) { json(res, 400, { error: "Unknown archive entry." }); return; }
      const meta = restoreArchiveEntry(safeSlug(slug));
      json(res, 200, { ok: true, meta });
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  // Koios proxy
  if (req.method === "GET" && url.pathname.startsWith("/api/koios/")) {
    const network  = url.searchParams.get("network") || "mainnet";
    const host     = KOIOS_HOSTS[network] || KOIOS_HOSTS.mainnet;
    const endpoint = "/api/v1" + url.pathname.replace("/api/koios", "");
    const qs = new URLSearchParams(url.searchParams); qs.delete("network");
    const query = qs.toString() ? "?" + qs.toString() : "";
    try {
      // The member's own network goes to the Koios address in settings (a local devnet included).
      const r = network === SETTINGS.network
        ? await fetch(SETTINGS.koios + url.pathname.replace("/api/koios", "") + query, { signal: AbortSignal.timeout(30000) })
            .then(async x => ({ status: x.status, body: await x.text() }))
        : await koiosFetch(host, endpoint + query);
      res.writeHead(r.status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
      res.end(r.body);
    } catch (e) { json(res, 502, { error: e.message }); }
    return;
  }

  res.writeHead(404); res.end("Not found");

}).listen(PORT, () => {
  console.log(`\n  ✅  Countersign running → http://localhost:${PORT}\n\n  Ctrl+C to stop.\n`);
});
