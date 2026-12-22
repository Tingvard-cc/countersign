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
const { buildPackage, buildBatch, chainState, hotCredential, alreadyVoted, blake2b256 } = require("./votepackage");
const R = require("./rationale");
const ns = require("./nativescript");
const { buildVoteTransaction, parseWitness, verifySignature, assemble, evaluate, inputsUnspent, submitTx, confirmations, txInputs, sameVotes, dec } = require("./votetx");
const { Refuse, HOST, shownHost, clientIp, readJson, json, page, offlinePage, serve, writeFile, readJsonFile, SAFE } = require("./web");
const { accounts } = require("./accounts");
const { loadWallet } = require("./feewallet");
const { settings: SETTINGS, txUrl } = require("./settings");
const NAME = SETTINGS.name;
const fs      = require("fs");
const path    = require("path");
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
const VOTE_FILE    = path.join(BASE, "vote.json");   // the vote being signed, if any

const KOIOS_HOSTS = { mainnet: "https://api.koios.rest/api/v1", preprod: "https://preprod.koios.rest/api/v1" };

// ── Members ───────────────────────────────────────────────────────────────────
const MEMBERS = SETTINGS.people;   // from settings.json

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

// ── Logins and the logo (data/config.json) ────────────────────────────────────
const users = accounts(BASE, MEMBERS);
const isCid = c => /^[A-Za-z0-9]{40,120}$/.test(String(c || ""));
const logoCid = () => [users.store.load().signatureCid, process.env.SIGNATURE_CID, SETTINGS.signatureCid].find(isCid) || "";

// An archive entry's name: letters, digits, "-", "_" and "." only, and never "." or "..".
const safeSlug = s => { s = String(s || ""); return /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(s) && !/^\.+$/.test(s) ? s : null; };

// A draft's file name, made of the same characters and ending in .md. null if it can't be used.
const draftFile = s => { s = String(s || ""); return /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,150}\.md$/.test(s) ? s : null; };
/** The saved draft: { text, d (its parts), content (a fingerprint of what it says, without the tally) }. */
function readDraft(name) {
  let text; try { text = fs.readFileSync(path.join(MD_DIR, name), "utf-8"); } catch { throw new Refuse(404, "File not found"); }
  let d; try { d = R.parse(text); } catch (e) { throw new Refuse(400, e.message); }
  return { text, d, content: crypto.createHash("sha256").update(R.content(d)).digest("hex") };
}

// ── Votes helpers ─────────────────────────────────────────────────────────────
function votesPath(mdFilename) {
  const base = path.basename(mdFilename).replace(/\.md$/i, "");
  return path.join(VOTES_DIR, base + ".json");
}
const loadVotes = name => readJsonFile(votesPath(name)) || {};
/** The votes that count: those cast on exactly this text. The others are listed as stale until they are cast again. */
function votesNow(name, draft = readDraft(name)) {
  const all = loadVotes(name), votes = {}, stale = [], by = {};
  for (const m of MEMBERS) if (Object.hasOwn(all, m.id)) { if (all[m.id] && all[m.id].content === draft.content && all[m.id].name === m.name) { votes[m.id] = all[m.id].vote; by[m.id] = all[m.id].by; } else stale.push(m.id); }
  return { votes, stale, by, content: draft.content };
}
/** The exact text to publish, from the saved draft and the votes that count. */
function documentFor(name, draft = readDraft(name)) {
  const wrong = R.problems(draft.d); if (wrong.length) throw new Refuse(400, wrong.join(" "));
  return JSON.stringify(R.build(draft.d, R.count(votesNow(name, draft).votes, MEMBERS), logoCid()), null, 2);
}
/** A saved JSON is only uploaded while it is still what the draft and the votes say, and only if the team has decided. */
function stillCurrent(file) {
  const meta = readJsonFile(path.join(JSON_DIR, path.basename(file.name, ".json") + ".meta.json")) || {}, name = draftFile(meta.markdownFile);
  if (!name) throw new Error("It isn't linked to a draft. Open the draft and save the JSON again.");
  const bytes = fs.readFileSync(file.path), draft = readDraft(name);
  if (!bytes.equals(Buffer.from(documentFor(name, draft)))) throw new Error(`${name} or its votes changed after the JSON was saved. Check it, and save the JSON again.`);
  const why = R.notReady(JSON.parse(bytes), MEMBERS.length); if (why) throw new Error(why);
  return { bytes, name, text: draft.text };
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
  writeFile(
    path.join(dir, String(nextV).padStart(4, "0") + ".json"),
    JSON.stringify({ v: nextV, timestamp: new Date().toISOString(), userId, userName, content }, null, 2)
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
const loadComments = name => readJsonFile(commentsPath(name)) || [];
function addComment(mdFilename, userId, userName, text) {
  const list = loadComments(mdFilename);
  const c = { id: crypto.randomBytes(4).toString("hex"), userId, userName, text: text.trim(), timestamp: new Date().toISOString() };
  list.push(c);
  writeFile(commentsPath(mdFilename), JSON.stringify(list, null, 2));
  return c;
}

// ── Status helpers ────────────────────────────────────────────────────────────
const VALID_STATUSES = ["draft", "review", "approved"];
function statusPath(mdFilename) {
  return path.join(STATUS_DIR, path.basename(mdFilename).replace(/\.md$/i, "") + ".json");
}
// An approval is for the text that was approved. After an edit the draft is back in review.
function loadStatus(name) {
  const s = readJsonFile(statusPath(name)) || { status: "draft" };
  if (s.status !== "approved") return s;
  let same = false; try { same = readDraft(name).content === s.content; } catch {}
  return same ? s : { ...s, status: "review", changed: true };
}

// ── Archive helpers ───────────────────────────────────────────────────────────
// Earlier versions of an entry are kept in archive/.previous, so a rationale behind a cast vote is never lost.
function keepPrevious(slug) {
  const dir = path.join(ARCHIVE_DIR, slug), old = path.join(ARCHIVE_DIR, ".previous");
  if (!fs.existsSync(dir)) return;
  fs.mkdirSync(old, { recursive: true }); fs.renameSync(dir, path.join(old, `${slug}-${Date.now()}`));
}
/** jsonFile: like "rationale-gov_action1xxx.json"; ready: exactly what was uploaded (stillCurrent). */
function archiveEntry(jsonFile, cid, ready) {
  const slug = path.basename(jsonFile, ".json"), dir = path.join(ARCHIVE_DIR, slug);
  keepPrevious(slug); fs.mkdirSync(dir, { recursive: true });
  writeFile(path.join(dir, "rationale.json"), ready.bytes);
  writeFile(path.join(dir, "rationale.md"), ready.text);
  writeFile(path.join(dir, "meta.json"), JSON.stringify({ slug, originalJsonFile: jsonFile, originalMarkdownFile: ready.name, cid: `ipfs://${cid}`, archivedAt: new Date().toISOString() }, null, 2));
  // The working copies go, unless someone changed them during the upload.
  const drop = (f, same) => { try { if (fs.readFileSync(f).equals(Buffer.from(same))) fs.unlinkSync(f); } catch {} };
  drop(path.join(JSON_DIR, jsonFile), ready.bytes); drop(path.join(MD_DIR, ready.name), ready.text);
  if (!fs.existsSync(path.join(JSON_DIR, jsonFile))) { try { fs.unlinkSync(path.join(JSON_DIR, slug + ".meta.json")); } catch {} }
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

// Puts the draft back for editing. The JSON is made again from it, so what is uploaded always matches the draft and its votes.
function restoreArchiveEntry(slug) {
  const dir = path.join(ARCHIVE_DIR, slug), meta = readJsonFile(path.join(dir, "meta.json"));
  if (!meta) throw new Refuse(400, "Unknown archive entry.");
  const name = draftFile(meta.originalMarkdownFile); let text = null;
  try { text = fs.readFileSync(path.join(dir, "rationale.md"), "utf-8"); } catch {}
  if (!name || text === null) throw new Refuse(400, "This entry has no draft to restore.");
  if (fs.existsSync(path.join(MD_DIR, name))) throw new Refuse(409, `There is already a draft called ${name}. Rename or delete it first.`);
  writeFile(path.join(MD_DIR, name), text); keepPrevious(slug);
  return meta;
}
/** Every uploaded rationale, for building votes: { slug, cid, bytes }. */
const archived = () => listArchive().map(m => { try { return { slug: safeSlug(m.slug), cid: m.cid, bytes: fs.readFileSync(path.join(ARCHIVE_DIR, m.slug, "rationale.json")) }; } catch { return null; } }).filter(e => e && e.slug);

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
const loadVote = () => readJsonFile(VOTE_FILE);
const saveVote = v => writeFile(VOTE_FILE, JSON.stringify(v, null, 2));

async function walletBalance() {
  try {
    const r = await fetch(`${SETTINGS.koios}/address_info`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ _addresses: [wallet().address] }), signal: AbortSignal.timeout(20000) });
    const [a] = await r.json();
    return a ? Number(a.balance) : 0;
  } catch { return null; }
}

// The last time the current body.json was sent, or null. (An earlier one may have been sent before this one was made.)
const sentNow = v => v.tx ? (v.attempts || []).filter(a => a.txId === v.tx.txId).pop() || null : null;

// What the page shows. Never includes the wallet key.
function voteView(v, userId) {
  if (!v) return { open: false };
  const w = v.tx ? v.witnesses.filter(x => x.txId === v.tx.txId) : [];
  return {
    open: true, startedAt: v.startedAt, startedBy: v.startedBy, votes: v.labels,
    claims: v.claims.map(c => ({ name: (MEMBERS.find(m => m.id === c.user) || {}).name || c.user, key: c.keyHash.slice(0, 8), mine: c.user === userId, at: c.at })),
    myClaim: v.claims.some(c => c.user === userId),
    tx: v.tx ? { txId: v.tx.txId, fee: v.tx.fee, checks: v.tx.checks, builtAt: v.tx.builtAt, until: v.tx.until, expired: expired(v.tx), spent: v.spent === v.tx.txId,
      signers: v.tx.signers.map(k => ({ name: nameOfKey(k), key: k.slice(0, 8), signed: w.some(x => x.keyHash === k) })) } : null,
    ready: !!(v.tx && v.tx.signers.every(k => w.some(x => x.keyHash === k))),
    submitted: v.submitted || null,
    sent: v.submitted ? null : sentNow(v), seen: !v.submitted && !!v.seen, earlier: !v.submitted && !sentNow(v) && (v.attempts || []).length > 0,
    outdated: v.submitted ? null : outdated(v),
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
// Every submitted transaction is remembered (data/submitted.json) until it is on the chain, another one of ours that spends the
// same payment is, or it has expired. Until then it may still reach the chain, so any new vote transaction spends the same
// inputs: the two conflict and at most one is ever accepted. That the chain service calls an input spent is not enough.
// Nobody else can submit a signed body.json: it also needs the fee wallet's signature, which is only made at that moment.
const DEEP = 3;                                      // confirmations before a vote counts as cast: a block or two can still be undone
const SUBMITS_FILE = path.join(BASE, "submitted.json");
const loadSubmits = () => readJsonFile(SUBMITS_FILE) || [];
const saveSubmits = l => writeFile(SUBMITS_FILE, JSON.stringify(l, null, 2));
async function openSubmits() {                       // the remembered transactions that could still be accepted
  const list = loadSubmits();
  if (!list.length) return [];
  const open = [], done = [];
  const over = x => x.until && Date.now() > Date.parse(x.until) + 3600e3;          // expired for an hour: no node takes it any more
  for (const x of list) if (!over(x)) (await confirmations(x.txId) >= DEEP ? done : open).push(x);
  const left = open.filter(x => !done.some(d => d.inputs.some(i => x.inputs.includes(i))));
  if (left.length !== list.length) saveSubmits(left);
  return left;
}

// Build body.json for those who claimed. The fee is paid by the tool's wallet.
async function buildForClaims(v) {
  const hotHex = (await hotCredential()).hex;
  const signers = v.script ? v.claims.map(c => c.keyHash) : v.claims.slice(0, need(v)).map(c => c.keyHash);
  const earlier = await openSubmits();
  const t = await buildVoteTransaction({ votes: v.votes, adminAddress: wallet().address, hotHex, signerSets: [signers], earlier });
  if (!t.checks.every(c => c[1])) throw new Error("A safety check failed; nothing was built.");
  const x = t.variants[0];
  v.tx = { signers, txId: x.txId, txCbor: x.txCbor, fee: x.fee, checks: t.checks, builtAt: new Date().toISOString(), until: t.until };
  v.voterKind = t.voterKind; v.hotHex = hotHex; v.witnesses = [];
}
const expired = tx => !!tx.until && Date.now() > Date.parse(tx.until);

// Why this vote may no longer be signed, or null: its rationale was replaced or taken back after the vote was opened.
function outdated(v) {
  const now = archived();
  if (v.labels.some(l => !l.slug)) return "This vote was started with an earlier version of Countersign.";
  for (const l of v.labels) {
    const e = now.find(x => x.slug === l.slug);
    if (!e) return "A rationale in this vote was taken back for editing.";
    if (e.cid !== l.url || blake2b256(e.bytes) !== l.hash) return "A rationale in this vote has been replaced by a corrected one.";
  }
  return null;
}
function checkCurrent(v) { const why = outdated(v); if (why) throw new Refuse(409, `${why} Cancel this vote and start it again.`); }

// The vote is cast when the chain shows the transaction, not before. Returns the vote, marked as submitted if so.
async function settle(v) {
  if (!v || v.submitted) return v;
  v.seen = null;
  for (const id of new Set((v.attempts || []).map(a => a.txId))) {
    const n = await confirmations(id); if (n === null) continue;
    if (n < DEEP) { v.seen = id; break; }
    v.submitted = { txHash: id, at: new Date().toISOString(), by: (v.attempts.find(a => a.txId === id) || {}).by }; saveVote(v);
    discord(`🚀 **${NAME}'s vote is on-chain**:\n${voteList(v)}\n${txUrl(id)}`);
    break;
  }
  return v;
}
// After sending: look every 15 seconds for half an hour. After that, opening the page looks again.
let watching = false;
async function watchChain() {
  if (watching) return; watching = true;
  try { for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 15000).unref()); const v = await serial(async () => settle(loadVote()).catch(() => ({}))); if (!v || v.submitted) break; } }
  catch (e) { console.log(`  Looking for the vote on the chain: ${e.message}`); } finally { watching = false; }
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
  } catch (e) { const m = `Could not reach Discord (${e.name === "TimeoutError" ? "no answer" : "check the address in DISCORD_WEBHOOK"}).`; console.log("  " + m); return m; }      // the error itself can hold the secret address
}
const voteList = v => v.labels.map(l => `• ${l.vote}: \`${l.govActionId}\`\n  rationale ${l.url || ""} · fingerprint \`${l.hash || ""}\``).join("\n");
const envelope = v => ({ type: "Tx ConwayEra", description: "Ledger Cddl Format", cborHex: v.tx.txCbor });
const bodyFile = v => ({ name: "body.json", text: JSON.stringify(envelope(v), null, 4) + "\n" });
const announceBody = v => discord(`📄 **${v.claims.map(c => memberName(c.user)).join(" and ")}** sign this vote. Here is body.json. Open it with check.html on your offline computer to see what it does, sign it there, and upload your .witness in Countersign.\ntx \`${v.tx.txId}\` · fee ${(v.tx.fee / 1e6).toFixed(2)} ada (paid by the tool) · works until ${v.tx.until}`, bodyFile(v));
let lowWarnedAt = 0;
async function warnIfLow() {
  const b = await walletBalance();
  if (b != null && b < 5e6 && Date.now() - lowWarnedAt > 24 * 3600e3) {
    lowWarnedAt = Date.now();
    await discord(`⛽ Countersign's fee wallet is low: ${(b / 1e6).toFixed(2)} ada. Please top it up (at least 5 ada in one payment):\n\`${wallet().address}\``);
  }
}

const FLAG = { "--yes": "yes", "--no": "no", "--abstain": "abstain" };
const votePart = p => ({ txId: p.item.txId, index: p.item.index, vote: FLAG[p.item.flag], url: p.item.url, hash: p.item.hash });                       // what goes in the transaction
const labelPart = p => ({ govActionId: p.govActionId, vote: p.vote, slug: p.slug, txId: p.item.txId, index: p.item.index, url: p.item.url, hash: p.item.hash, internalVote: p.internalVote });   // what people see
// Open a vote for every uploaded rationale awaiting the member's vote. Returns the vote, or throws.
// change: the slug of one uploaded rationale whose action the member has already voted on; the new vote replaces the old.
async function startVote(by, change) {
  let entries = archived();
  if (change) entries = entries.filter(e => e.slug === change);
  if (change && !entries.length) throw new Error("That rationale is not in the archive.");
  const batch = await buildBatch(entries, MEMBERS.length, { allowVoted: !!change });
  if (change && !batch.pkgs.length) throw new Error("That action is no longer open for voting.");
  if (change && !batch.pkgs[0].replaces) throw new Error(`${NAME} has not voted on this action yet: use Start a vote instead.`);
  if (!batch.pkgs.length) throw new Error("Nothing pending: every uploaded rationale for an open action has been voted on.");
  // One rationale with a problem doesn't hold up the others. It goes in a later vote, and people are told.
  const pkgs = batch.pkgs.filter(p => p.ready && !p.problems.length), problems = batch.problems;
  if (!pkgs.length) throw new Error("Fix these first: " + problems.join("; "));
  return { startedAt: new Date().toISOString(), startedBy: by,
    votes: pkgs.map(votePart), labels: pkgs.map(labelPart), leftOut: problems,
    claims: [], tx: null, witnesses: [], submitted: null, change: change || null,
    required: batch.group && batch.group.threshold != null ? batch.group.threshold : 2,
    keys: (batch.group && batch.group.keyHashes) || null,        // who may claim
    script: (batch.group && batch.group.script) || null };      // native script: claims run until it is satisfied
}

// After an upload: open the vote, or add to one nobody has started signing yet. Returns a line for the log.
function autoVote() { return serial(autoVoteNow); }
async function autoVoteNow() {
  let v = await settle(loadVote());
  const why = v && !v.submitted && outdated(v);
  if (why && (v.attempts || []).length) {
    await discord(`⚠️ ${why} But the vote with the earlier one was already sent. If it reaches the chain, an admin can change the vote.`);
    return "The vote with the earlier rationale was already sent. If it reaches the chain, use Change vote in the archive.";
  }
  if (why) {                                         // nobody may sign the old one: close this round, whatever its state
    fs.renameSync(VOTE_FILE, VOTE_FILE.replace(/\.json$/, `.cancelled-${Date.now()}.json`));
    await discord(`✕ ${why} The vote was closed.${v.tx ? " **Do not sign the posted body.json.**" : ""}${v.claims.length ? " Everyone who volunteered has to look at the new one and volunteer again." : ""}`);
    if (v.change) return `${why} The vote change was closed. Start it again from the archive.`;
    v = null;
  }
  if (v && !v.submitted && v.change) return "A vote change is open; the new rationale goes in the next vote.";
  if (v && !v.submitted && v.tx) {
    await discord(`📥 A rationale was uploaded while ${v.claims.map(c => memberName(c.user)).join(" and ")} are signing. It will go in the next vote.`);
    return "A vote is already being signed; the new rationale goes in the next vote.";
  }
  let nv;
  try {
    nv = await startVote("auto");
    if (v && !v.submitted && nv.leftOut.length && !v.votes.every(x => nv.votes.some(y => y.txId === x.txId && y.index === x.index))) throw new Error("Fix these first: " + nv.leftOut.join("; "));
  }
  catch (e) {
    if (/^Nothing pending/.test(e.message)) return "No vote opened: " + e.message;
    await discord(`⚠️ Rationale uploaded, but the vote could not be opened: ${e.message}`);
    return "Vote not opened: " + e.message;
  }
  // Volunteers agreed to sign the votes they saw. If anything in them differs now, they are asked again.
  if (v && !v.submitted && JSON.stringify(nv.votes) === JSON.stringify(v.votes)) return "The vote is already open for signing.";
  const again = v && !v.submitted && v.claims.length ? " The votes changed, so everyone who volunteered has to volunteer again." : "";
  saveVote(nv);
  await discord(`🗳 **Vote ready to sign** (${nv.labels.length}):\n${voteList(nv)}\n${firstN(need(nv))} to click **I'll sign** in Countersign sign it${SITE_URL ? `: ${SITE_URL}` : "."}${again}${leftOut(nv)}`);
  warnIfLow();
  return `Vote opened for signing (${nv.labels.length}). ${firstN(need(nv))} to click "I'll sign" sign it.${again}${leftOut(nv)}`;
}
const leftOut = v => (v.leftOut || []).length ? ` Not included: ${v.leftOut.join("; ")}` : "";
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
function pinataAdd(fileContent, name) {
  return new Promise((resolve, reject) => {
    const key = process.env.PINATA_JWT;
    if (!key) { reject(new Error("No IPFS provider is configured on the server (FILEBASE_* or PINATA_JWT)")); return; }
    const filename    = name.replace(/"/g, "");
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
function filebaseAdd(data, name) {
  return new Promise((resolve, reject) => {
    const objectName = encodeURIComponent(name);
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
async function ipfsAdd(data, name) {
  if (SETTINGS.localIpfs) {             // devnet: the Sandbox's local store only
    const r = await fetch(SETTINGS.localIpfs + "/ipfs/add", { method: "POST", body: data, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`Devnet IPFS store: HTTP ${r.status}`);
    return (await r.json()).cid;
  }
  const jobs = [];
  if (filebaseSet()) jobs.push(["Filebase", filebaseAdd(data, name)]);
  if (process.env.PINATA_JWT) jobs.push(["Pinata", pinataAdd(data, name)]);
  if (!jobs.length) throw new Error("No IPFS provider configured (FILEBASE_* or PINATA_JWT)");
  const cids = [];
  for (const [name, job] of jobs) {
    try { cids.push(await job); } catch (e) { throw new Error(`${name}: ${e.message}`); }
  }
  if (new Set(cids).size !== 1) throw new Error(`Providers returned different CIDs: ${cids.join(", ")}`);
  if (!isCid(cids[0])) throw new Error("The provider's answer is not a valid CID.");
  return cids[0];
}

// ── HTTP server ───────────────────────────────────────────────────────────────
const PICTURES = "https://ipfs.filebase.io https://ipfs.io https://*.ipfs.dweb.link";
const SMALL = 16e3, LARGE = 2e6, PICTURE = 6e6;                       // the most a request may hold, in bytes
const no = (status, message) => { throw new Refuse(status, message); };
const draftOf = name => draftFile(name) || no(400, "That file name can't be used.");

const server = serve(async (req, res, url) => {
  if (req.method === "GET" && url.pathname === "/setup") { res.writeHead(302, { Location: "/" }); res.end(); return; }   // already set up
  if (req.method === "GET" && url.pathname === "/check.html") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Disposition": 'attachment; filename="check.html"', ...SAFE }); res.end(offlinePage()); return; }
  if (req.method === "GET" && ["/", "/index.html"].includes(url.pathname)) { page(res, HTML, PICTURES); return; }                                // the team's workspace
  if (req.method === "GET" && url.pathname === "/rationale.js") { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", ...SAFE }); res.end(fs.readFileSync(path.join(__dirname, "rationale.js"))); return; }
  if (!url.pathname.startsWith("/api/")) { res.writeHead(404, SAFE); res.end("Not found"); return; }

  const route = `${req.method} ${url.pathname}`, token = req.headers["x-token"], q = k => url.searchParams.get(k) || "";

  // ── Before logging in ──
  if (route === "GET /api/members") {
    json(res, 200, { members: MEMBERS.map(m => ({ id: m.id, name: m.name, admin: m.admin })),
      org: { name: NAME, authorName: SETTINGS.authorName, network: SETTINGS.network, explorer: SETTINGS.explorer, credentialType: SETTINGS.credential.type } });
    return;
  }
  if (route === "POST /api/auth") {
    const b = await readJson(req, SMALL);
    json(res, 200, { ok: true, ...await users.login(clientIp(req), String(b.userId || ""), b.password, b.device) });
    return;
  }
  const me = users.session(token);
  if (route === "GET /api/auth/check") { json(res, 200, me ? { ok: true, user: { id: me.id, name: me.name, admin: me.admin }, choose: me.choose } : { ok: false }); return; }

  // ── Everything below needs a login. The page sends its token in the X-Token header, never in an address. ──
  if (!me) no(401, "Not authenticated");
  if (route === "POST /api/auth/logout") { users.logout(token); json(res, 200, { ok: true }); return; }
  if (route === "POST /api/auth/password") { await users.choose(token, (await readJson(req, SMALL)).newPassword); json(res, 200, { ok: true }); return; }
  if (me.choose) throw new Refuse(403, "Choose your own password first.", { choose: true });
  const admin = () => { if (!me.admin) no(403, "Admin only"); };

  if (route === "POST /api/auth/reset-password") {                    // a new one-time password, shown once to the administrator
    const { targetUserId } = await readJson(req, SMALL); admin();
    if (!MEMBERS.find(m => m.id === targetUserId)) no(400, "Unknown user");
    json(res, 200, { ok: true, password: await users.reset(targetUserId) });
    return;
  }

  // ── Internal votes: each counts for one exact text ──
  if (route === "GET /api/votes") { json(res, 200, votesNow(draftOf(q("file")))); return; }
  if (route === "POST /api/vote") {
    const { file, vote, targetUserId, content } = await readJson(req, SMALL), name = draftOf(file), target = targetUserId || me.id;
    if (target !== me.id) admin();
    if (!MEMBERS.find(m => m.id === target)) no(400, "Unknown user");
    if (!["yes", "no", "abstain", "against", null].includes(vote)) no(400, "Invalid vote value");
    if (content !== readDraft(name).content) no(409, "The saved text has changed since you opened it. Open it again, read it, and then vote.");
    const votes = loadVotes(name), has = votes[target];
    if (target !== me.id && has && has.content === content && has.by === target && has.name === memberName(target)) no(409, `${memberName(target)} has voted already. Only they can change it.`);
    if (vote === null) delete votes[target]; else votes[target] = { vote, content, name: (MEMBERS.find(m => m.id === target) || {}).name, by: me.id, at: new Date().toISOString() };
    writeFile(votesPath(name), JSON.stringify(votes, null, 2));
    json(res, 200, { ok: true, ...votesNow(name) });
    return;
  }

  // ── Settings: the logo ──
  if (route === "GET /api/config") { json(res, 200, { ipfsKeySet: !!ipfsKey(), signatureCid: logoCid() }); return; }
  if (route === "POST /api/upload-signature") {                       // { filename, dataUrl } or { clear: true }
    const b = await readJson(req, PICTURE); admin();
    if (b.clear) { users.store.change(c => { delete c.signatureCid; }); json(res, 200, { ok: true }); return; }
    const m = /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.dataUrl || ""));
    if (!m) no(400, "Choose a picture (PNG, JPEG, GIF, WebP or SVG).");
    if (!ipfsKey()) no(400, "No IPFS provider is configured on the server (FILEBASE_* or PINATA_JWT)");
    const cid = await ipfsAdd(Buffer.from(m[2], "base64"), `logo-${Date.now()}.${m[1].replace("+xml", "").replace("jpeg", "jpg")}`);
    users.store.change(c => { c.signatureCid = cid; });
    json(res, 200, { ok: true, cid });
    return;
  }

  // ── The published document, made here from the saved draft and the stored votes ──
  if (route === "POST /api/save-json") {
    const { file, content } = await readJson(req, SMALL), name = draftOf(file), draft = readDraft(name);
    if (content !== draft.content) no(409, "The saved text has changed since you opened it. Open it again first.");
    const text = documentFor(name, draft), slug = `rationale-${draft.d.govActionId}`;
    writeFile(path.join(JSON_DIR, slug + ".meta.json"), JSON.stringify({ markdownFile: name, savedAt: new Date().toISOString() }));
    writeFile(path.join(JSON_DIR, slug + ".json"), text);
    json(res, 200, { ok: true, filename: slug + ".json", text, warning: R.notReady(JSON.parse(text), MEMBERS.length) });
    return;
  }
  if (route === "GET /api/pending") { json(res, 200, { files: pendingFiles().map(f => f.name) }); return; }

  // ── Drafts ──
  if (route === "GET /api/markdowns") {
    const files = fs.readdirSync(MD_DIR).filter(f => draftFile(f) === f).sort(), statuses = {}, pending = {};
    // pending: the draft's action is still open and the member has not voted on it (or it has no action ID yet).
    // If the chain cannot be read, every draft counts as pending so nothing is hidden by mistake.
    let state = null;
    try { state = await chainState(); } catch {}
    for (const f of files) {
      let id = ""; try { id = R.parse(fs.readFileSync(path.join(MD_DIR, f), "utf-8")).govActionId; } catch {}
      statuses[f] = loadStatus(f).status;
      pending[f] = !state || !id.startsWith("gov_action1") || (state.open.has(id) && !state.voted.has(id));
    }
    json(res, 200, { files, statuses, pending });
    return;
  }
  if (route === "GET /api/markdown") {
    const f = draftOf(q("file")); let draft;
    try { draft = readDraft(f); } catch (e) { if (e.status !== 400) throw e; throw new Refuse(400, e.message, { raw: fs.readFileSync(path.join(MD_DIR, f), "utf-8") }); }   // the text, so it can be repaired
    json(res, 200, { filename: f, content: draft.text, id: draft.content }); return;
  }
  if (route === "POST /api/save-markdown") {
    const { filename, content, base, replace } = await readJson(req, LARGE);      // base: the saved text this one was made from
    if (typeof content !== "string") no(400, "filename and content required");
    const name = draftFile(String(filename || "").trim().replace(/(\.md)?$/i, ".md").replace(/[^a-z0-9_\-\.]/gi, "_")) || no(400, "That file name can't be used.");
    try { R.parse(content); } catch (e) { no(400, e.message); }
    if (replace !== true && fs.existsSync(path.join(MD_DIR, name))) {
      let now = null; try { now = readDraft(name).content; } catch {}                // one that can't be read may be replaced; the history keeps it
      if (now && now !== base) throw new Refuse(409, base ? "Someone else saved this draft after you opened it." : `There is already a draft called ${name}.`, { conflict: true });
      if (!now) saveVersion(name, fs.readFileSync(path.join(MD_DIR, name), "utf-8"), me.id, me.name);
    }
    writeFile(path.join(MD_DIR, name), content);
    json(res, 200, { ok: true, filename: name, version: saveVersion(name, content, me.id, me.name), id: readDraft(name).content });
    return;
  }
  if (route === "DELETE /api/markdown") {
    const f = draftOf(q("file"));
    try { fs.unlinkSync(path.join(MD_DIR, f)); } catch { no(404, "File not found"); }
    try { fs.unlinkSync(votesPath(f)); } catch {}
    for (const p of pendingFiles()) {                                    // and a JSON made from it that wasn't uploaded
      const meta = p.path.replace(/\.json$/, ".meta.json"); let from = null; try { from = (readJsonFile(meta) || {}).markdownFile; } catch {}
      if (from === f) for (const x of [p.path, meta]) try { fs.unlinkSync(x); } catch {}
    }
    json(res, 200, { ok: true });
    return;
  }
  if (route === "GET /api/versions") { json(res, 200, { versions: listVersions(draftOf(q("file"))) }); return; }
  if (route === "GET /api/version") { json(res, 200, getVersion(draftOf(q("file")), parseInt(q("v"), 10) || 0) || no(404, "Version not found")); return; }
  if (route === "GET /api/comments") { json(res, 200, { comments: loadComments(draftOf(q("file"))) }); return; }
  if (route === "POST /api/comments") {
    const { file, text } = await readJson(req, 64e3);
    if (typeof text !== "string" || !text.trim()) no(400, "file and text required");
    json(res, 200, { ok: true, comment: addComment(draftOf(file), me.id, me.name, text) });
    return;
  }
  if (route === "GET /api/status") { json(res, 200, loadStatus(draftOf(q("file")))); return; }
  if (route === "POST /api/status") {
    const { file, status, content } = await readJson(req, SMALL), name = draftOf(file);
    if (!VALID_STATUSES.includes(status)) no(400, "file and valid status required");
    if (content !== readDraft(name).content) no(409, "The saved text has changed since you opened it. Open it again first.");
    writeFile(statusPath(name), JSON.stringify({ status, content, updatedAt: new Date().toISOString(), userId: me.id, userName: me.name }, null, 2));
    json(res, 200, { ok: true });
    return;
  }

  // ── Upload everything pending. The answer comes line by line, each a JSON [type, data]. ──
  if (route === "POST /api/upload-all") {
    await readJson(req, SMALL);
    res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no", ...SAFE });
    const send = (type, data) => { try { res.write(JSON.stringify([type, data]) + "\n"); } catch {} };
    if (uploading) { send("stop", "Someone else is uploading just now. Wait a moment."); res.end(); return; }
    uploading = true;
    try { await uploadAll(send); } catch (e) { send("stop", e.message); } finally { uploading = false; res.end(); }
    return;
  }

  // ── Archive ──
  if (route === "GET /api/archive") { json(res, 200, { entries: listArchive() }); return; }
  if (route === "GET /api/archive/file") {
    const slug = safeSlug(q("slug")), file = q("file");
    if (!slug || !["rationale.md", "rationale.json", "meta.json"].includes(file)) no(400, "Unknown archive file.");
    let content; try { content = fs.readFileSync(path.join(ARCHIVE_DIR, slug, file), "utf-8"); } catch { no(404, "Not found"); }
    json(res, 200, { content });
    return;
  }
  if (route === "POST /api/archive/restore") {
    const slug = safeSlug((await readJson(req, SMALL)).slug); if (!slug) no(400, "Unknown archive entry.");
    json(res, 200, { ok: true, meta: restoreArchiveEntry(slug) });
    return;
  }

  // ── Vote packages, for building the transaction elsewhere ──
  if (route === "GET /api/vote-package") {
    const e = archived().find(x => x.slug === q("slug")); if (!e) no(400, "Unknown archive entry.");
    try { json(res, 200, await buildPackage(e.bytes, e.cid, MEMBERS.length)); } catch (err) { no(400, err.message); }
    return;
  }
  if (route === "GET /api/vote-batch") { try { json(res, 200, await buildBatch(archived(), MEMBERS.length)); } catch (e) { no(400, e.message); } return; }
  // An unsigned transaction for every pending vote, one per possible set of signers. Nothing is signed or submitted.
  if (route === "POST /api/vote-tx") {
    const { adminAddress } = await readJson(req, SMALL);
    if (!new RegExp(`^${SETTINGS.addrHrp}1[02-9ac-hj-np-z]{50,110}$`).test(String(adminAddress || ""))) no(400, `Give the administrator's ${SETTINGS.network} address (${SETTINGS.addrHrp}1…).`);
    try {
      const batch = await buildBatch(archived(), MEMBERS.length);
      if (!batch.pkgs.length) throw new Error("Nothing pending: no uploaded rationale awaits a vote.");
      if (!batch.ready) throw new Error("Fix the vote package problems first: " + batch.problems.join("; "));
      const t = await buildVoteTransaction({ votes: batch.pkgs.map(votePart), adminAddress, hotHex: (await hotCredential()).hex });
      json(res, 200, { ...t, votes: batch.pkgs.map(labelPart), variants: t.variants.map(v => ({ ...v, envelope: { type: "Tx ConwayEra", description: "Ledger Cddl Format", cborHex: v.txCbor } })) });
    } catch (e) { no(400, e.message); }
    return;
  }

  // ── Casting the vote ──
  if (url.pathname.startsWith("/api/vote/")) { await casting(req, res, me, url.pathname.slice("/api/vote/".length)); return; }

  // ── The two chain lookups the workspace needs ──
  const look = /^GET \/api\/koios(\/tip|\/proposal_list)$/.exec(route);
  if (look) {
    const network = q("network") || "mainnet", base = network === SETTINGS.network ? SETTINGS.koios : KOIOS_HOSTS[network];
    if (!base) no(400, "Unknown network");
    const qs = new URLSearchParams(url.searchParams); qs.delete("network");
    let r, text;
    try { r = await fetch(`${base}${look[1]}?${qs}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000) }); text = await r.text(); }
    catch { no(502, "The chain service didn't answer."); }
    res.writeHead(r.status, { "Content-Type": "application/json; charset=utf-8", ...SAFE }); res.end(text);
    return;
  }
  no(404, "Not found");
});

let uploading = false;
async function uploadAll(send) {
  const files = pendingFiles();
  if (!ipfsKey()) throw new Error("No IPFS provider is configured on the server (FILEBASE_* or PINATA_JWT). Nothing was uploaded.");
  if (!files.length) throw new Error("No rationales pending. Nothing was uploaded.");
  send("line", `Uploading ${files.length} rationale(s) to IPFS...`);
  const cids = [];
  for (const file of files) {
    send("line", `Uploading ${file.name}…`);
    try {
      const ready = stillCurrent(file);                                // refuses if the draft or a vote changed after the JSON was saved
      // The fingerprint is part of the stored name, so a corrected rationale never takes the place of an earlier one.
      const cid = await ipfsAdd(ready.bytes, `${path.basename(file.name, ".json")}-${blake2b256(ready.bytes).slice(0, 12)}.json`);
      if (!stillCurrent(file).bytes.equals(ready.bytes)) throw new Error("It changed during the upload. Upload it again.");   // a vote or edit made meanwhile
      const slug = archiveEntry(file.name, cid, ready);
      send("line", `Uploaded and pinned ✓ CID: ${cid}`); send("line", `Archived → archive/${slug}/`); cids.push(cid);
    } catch (e) { send("err", `Failed: ${e.message}`); }
  }
  if (cids.length) {
    send("line", "Opening the vote for signing…");
    try { send("line", await autoVote()); } catch (e) { send("err", `Vote not opened: ${e.message}`); }
    send("links", { raw: cids.map(c => `ipfs://${c}`).join(" "), ipfsio: cids.map(c => `https://ipfs.io/ipfs/${c}`).join(" "), dweb: cids.map(c => `https://dweb.link/ipfs/${c}`).join(" ") });
  }
  send("done", `Done — ${cids.length} of ${files.length} file(s) uploaded ✓`);
}

// Casting the vote: start → enough people claim ("I'll sign") → body.json → signatures → submit → seen on the chain.
async function casting(req, res, me, op) {
  const get = req.method === "GET";
  if (!get && req.method !== "POST") no(404, "Not found");
  const body = get ? {} : await readJson(req, 64e3);
  const run = async () => {
    let v = loadVote();
    const view = extra => json(res, 200, { ...voteView(v, me.id), ...extra });
    if (get && op === "status") {
      let silent = null;                                               // why the chain couldn't be asked
      if (v && !v.submitted && (v.attempts || []).length) await serial(async () => { v = loadVote(); try { v = await settle(v); } catch (e) { silent = e.message; } });
      view({ silent,  wallet: { address: wallet().address, balance: await walletBalance() }, namesConfigured: Object.keys(signerMap()).length > 0 });
      return;
    }
    if (get && op === "body") {
      if (!v || !v.tx || v.submitted) no(400, `No transaction yet: ${need(v || {})} members must say they will sign.`);
      checkCurrent(v);
      json(res, 200, { txId: v.tx.txId, envelope: envelope(v) });
      return;
    }
    if (get) no(404, "Not found");
    if (op === "discord-test") {
      if (!me.admin) no(403, "Only the admin can send a test message.");
      const err = await discord(`👋 Test message from Countersign (sent by ${memberName(me.id)}). Vote progress will be posted in this channel.`);
      if (err) no(400, err);
      json(res, 200, { note: "Sent. Check the Discord channel." });
      return;
    }
    try { v = await settle(v); } catch (e) { if (op !== "cancel") throw e; }
    if (op === "start") {
      if (v && !v.submitted) no(409, "A vote is already being signed. Cancel it first.");
      if (body.change && !me.admin) no(403, `Only the admin can change ${NAME}'s vote.`);
      if (body.change && !safeSlug(body.change)) no(400, "Unknown archive entry.");
      v = await startVote(me.id, body.change ? safeSlug(body.change) : null);
      saveVote(v); view(v.leftOut.length ? { note: leftOut(v).trim() } : {});
      discord(`${v.change ? `🔁 **Vote CHANGE ready to sign** (replaces ${NAME}'s current vote on-chain)` : "🗳 **Vote ready to sign**"} (${v.labels.length}), opened by ${memberName(me.id)}:\n${voteList(v)}\n${firstN(need(v))} to click **I'll sign** in Countersign sign it${SITE_URL ? `: ${SITE_URL}` : "."}`);
      warnIfLow();
      return;
    }
    if (!v || v.submitted) no(400, "No vote is being signed.");
    if (op === "cancel") {
      fs.renameSync(VOTE_FILE, VOTE_FILE.replace(/\.json$/, `.cancelled-${Date.now()}.json`));
      const sent = (v.attempts || []).length > 0;
      json(res, 200, { open: false, ...(sent ? { note: "Cancelled here. But this vote was already sent, so it can still reach the chain. A new vote uses the same payment, so only one of them can count." } : {}) });
      discord(`✕ The vote being signed was cancelled by ${memberName(me.id)}.${sent ? " It had already been sent, so it can still reach the chain." : v.tx ? " Do not sign the posted body.json." : ""}`);
      return;
    }
    if (op === "unclaim") {
      if (!v.claims.some(c => c.user === me.id)) no(400, "You have not said you will sign.");
      if (sentNow(v) || v.seen) no(409, "This vote was already sent. Wait until it is on the chain or has expired.");
      const hadTx = !!v.tx;
      v.claims = v.claims.filter(c => c.user !== me.id); v.tx = null; v.witnesses = [];
      if (v.claims.length && await enough(v)) { try { await buildForClaims(v); } catch { v.tx = null; } }   // the rest can still sign
      saveVote(v); view();
      discord(`↩ ${memberName(me.id)} stepped back.${hadTx ? " The posted body.json is no longer used; do not sign it." : ""} ${v.tx ? "A new body.json is ready for the remaining signers." : moreNeeded(v)}`, v.tx ? bodyFile(v) : undefined);
      return;
    }
    checkCurrent(v);                                                    // from here on: only for a rationale that is still the current one
    if (op === "claim") {
      if (v.claims.some(c => c.user === me.id)) { view(); return; }
      if (v.tx) no(409, "Enough members are already signing.");
      const keyHash = signerMap()[me.id] || String(body.keyHash || "").toLowerCase();
      if (!/^[0-9a-f]{56}$/.test(keyHash)) no(400, "Your voting key is not known to the tool; pick it from the list.");
      if (v.keys && !v.keys.includes(keyHash)) no(400, `Key ${keyHash.slice(0, 8)} is not one of ${NAME}'s signing keys on-chain.`);
      if (v.claims.some(c => c.keyHash === keyHash)) no(409, "That key is already claimed.");
      v.claims.push({ user: me.id, keyHash, at: new Date().toISOString() });
      if (await enough(v)) await buildForClaims(v);                    // nothing is saved if this fails, so the claim is undone
      saveVote(v); view();
      if (v.tx) announceBody(v); else discord(`✋ ${memberName(me.id)} will sign. ${moreNeeded(v)}`);
      return;
    }
    if (!v.tx) no(400, "There is no body.json to sign yet.");
    if (v.seen && (op === "rebuild" || op === "submit" || op === "witness")) { view({ note: "The vote is on the chain. It counts as cast after a few more blocks, usually within two minutes." }); return; }
    if (op === "rebuild") {                                             // after it expired, or its payment was spent: same signers, new transaction
      if (!expired(v.tx) && (await inputsUnspent(v.tx.txCbor)).ok) no(409, "The current body.json still works.");
      if ((v.attempts || []).length && !v.change) {                      // sent before, so look for the votes themselves too
        const hot = await hotCredential(), voted = await alreadyVoted(hot.hex, hot.script);
        if (!voted) no(400, "The chain service didn't answer, so Countersign can't tell whether the vote has arrived. Try again in a minute.");
        if (v.labels.every(l => voted.has(l.govActionId))) no(409, "The chain already shows a vote on each of these actions. Refresh in a few minutes. If this vote still isn't shown as cast, look at the votes in an explorer, and cancel this one.");
      }
      await buildForClaims(v); saveVote(v); view({ note: "There is a new body.json. Everyone signs again." });
      announceBody(v);
      return;
    }
    if (expired(v.tx)) no(409, "This body.json has expired: it works for three days. Make a new one and sign that.");
    if (op === "witness") {
      const file = path.basename(String(body.name || "file")).slice(0, 80); let w;
      try { w = parseWitness(String(body.text || "")); } catch (e) { no(400, `${file}: ${e.message}`); }
      if (!verifySignature(w.vkey, w.sig, v.tx.txId)) no(400, "This witness does not sign the current body.json (an older transaction?).");
      if (!v.tx.signers.includes(w.keyHash)) no(400, `Key ${w.keyHash.slice(0, 8)} is not one of the signers of this body.json.`);
      if (!v.witnesses.some(x => x.txId === v.tx.txId && x.keyHash === w.keyHash))
        v.witnesses.push({ txId: v.tx.txId, keyHash: w.keyHash, vkey: w.vkey.toString("hex"), sig: w.sig.toString("hex"), by: me.id, at: new Date().toISOString() });
      saveVote(v); view({ note: `${nameOfKey(w.keyHash)}'s signature is valid.` });
      discord(voteView(v).ready ? `✅ ${nameOfKey(w.keyHash)}'s signature received. All signatures are in: the vote can be submitted in Countersign.`
                                : `✅ ${nameOfKey(w.keyHash)}'s signature received. Waiting for ${v.tx.signers.length - v.witnesses.filter(x => x.txId === v.tx.txId).length} more.`);
      return;
    }
    if (op === "submit") {
      if (!voteView(v).ready) no(400, "All signatures are needed first.");
      if (!sameVotes(dec(Buffer.from(v.tx.txCbor, "hex")).value[0], v.votes, v.voterKind, v.hotHex)) no(400, "body.json does not hold the votes shown here. Cancel, and start again.");
      const unspent = await inputsUnspent(v.tx.txCbor);
      if (!unspent.ok) { v.spent = v.tx.txId; saveVote(v); no(409, `The payment in this body.json was used by another transaction, so it can't be sent. Check the explorer for a vote by ${NAME} first. If there is none, make a new body.json with the button above.`); }
      const ws = v.witnesses.filter(x => x.txId === v.tx.txId).map(x => ({ vkey: Buffer.from(x.vkey, "hex"), sig: Buffer.from(x.sig, "hex"), keyHash: x.keyHash }));
      ws.push(wallet().witness(v.tx.txId));
      const signed = assemble(v.tx.txCbor, ws);
      if (SETTINGS.credential.type === "credential-manager") await evaluate(signed);   // the Plutus scripts must still pass with everything in place
      checkCurrent(v);                                                    // the rationale may have been taken back while the chain was asked
      // Remember it before sending: from here on it may reach the chain whatever answer comes back.
      const first = !(v.attempts || []).length;
      v.attempts = [...(v.attempts || []), { txId: v.tx.txId, at: new Date().toISOString(), by: me.id }]; saveVote(v);
      saveSubmits([...loadSubmits().filter(x => x.txId !== v.tx.txId), { txId: v.tx.txId, inputs: txInputs(v.tx.txCbor), txCbor: v.tx.txCbor, until: v.tx.until, at: new Date().toISOString() }]);
      let problem = null;
      try { const id = await submitTx(signed); if (id !== v.tx.txId) problem = "The network gave an unexpected answer."; } catch (e) { problem = e.message; }
      watchChain();
      if (problem) no(400, `${problem}\n\nThe vote is not on-chain yet. Countersign keeps looking for it. Submitting again is safe: the same transaction can never be cast twice.`);
      // "Accepted by the network" isn't "on the chain". Only the chain itself makes it submitted (settle).
      try { v = await settle(v); } catch {}
      view({ note: v.submitted ? "The vote is on the chain." : "Sent. It counts once it is on the chain, usually within a minute or two." });
      if (!v.submitted && first) discord(`📡 ${NAME}'s vote was sent by ${memberName(me.id)}. Waiting for it to appear on the chain.`);
      warnIfLow();
      return;
    }
    no(404, "Not found");
  };
  const tell = async () => { try { await run(); } catch (e) { if (res.headersSent) throw e; throw e instanceof Refuse ? e : new Refuse(400, e.message); } };
  if (get || op === "discord-test") await tell(); else await serial(tell);   // only changes wait their turn
}

(async () => {
  if (SETTINGS.testPassword) { const known = users.store.load().passwords || {}; for (const m of MEMBERS) if (!known[m.id]) await users.store.set(m.id, SETTINGS.testPassword, false); }
  require("./accounts").nameVotes(VOTES_DIR, id => (MEMBERS.find(m => m.id === id) || {}).name || "");
  const first = await users.store.firstPasswords(MEMBERS);
  server.listen(PORT, HOST, () => {
    console.log(`\n  ✅  Countersign running → http://${shownHost}:${PORT}\n\n  Ctrl+C to stop.\n`);
    if (HOST !== "127.0.0.1" && !process.env.CLIENT_IP_HEADER) console.log("  ⚠️  CLIENT_IP_HEADER isn't set. If this server is behind a proxy or hosting service, all visitors look the same, and a stranger's\n      wrong guesses can block a first login from a new browser for 15 minutes. See the README.\n");
    if (first.length) console.log("  One-time passwords, shown only now. Give each person theirs; they choose their own at the first login:\n" + first.map(p => `      ${p.name}: ${p.password}`).join("\n") + "\n");
  });
  const v = loadVote(); if (v && !v.submitted && (v.attempts || []).length) watchChain();
})().catch(e => { console.error(`\n  Countersign can't start: ${e.message}\n`); process.exit(1); });
