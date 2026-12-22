// Who may log in: passwords (data/config.json, scrypt hashes), logins and the brake on guessing.
// Nobody shares a password. Each person gets a one-time password (from the setup page, the server log or an administrator)
// and must choose their own before they can do anything else.
"use strict";
const crypto = require("node:crypto"), path = require("node:path");
const { Refuse, writeFile, readJsonFile } = require("./web");

const MIN_PASSWORD = 10, IDLE = 12 * 3600e3, LONGEST = 7 * 24 * 3600e3;
const ABC = "abcdefghjkmnpqrstuvwxyz23456789-".slice(0, 31);          // no l, o, 0 or 1
const oneTime = () => Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => ABC[crypto.randomInt(ABC.length)]).join("")).join("-");
const scrypt = (pw, salt) => new Promise((ok, bad) => crypto.scrypt(String(pw), salt, 32, (e, k) => e ? bad(e) : ok(k)));
async function hash(pw) { const salt = crypto.randomBytes(16); return `scrypt$${salt.toString("hex")}$${(await scrypt(pw, salt)).toString("hex")}`; }

function open(dir) {
  const file = path.join(dir, "config.json");
  const load = () => readJsonFile(file) || {};                         // throws if it is damaged: nobody can log in then
  const save = cfg => writeFile(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  // Read, change and write without a pause between, so two changes at once can't undo each other.
  const change = f => { const cfg = load(); f(cfg); save(cfg); return cfg; };
  // was: the stored password this change is based on. If it was changed or reset meanwhile, nothing happens.
  async function set(id, pw, temporary, was) {
    const h = await hash(pw);
    change(c => {
      if (was !== undefined && (c.passwords || {})[id] !== was) throw new Refuse(409, "The password was changed in the meantime. Log in again."); c.passwords = { ...c.passwords, [id]: h }; c.temporary = { ...c.temporary, [id]: temporary || undefined }; });
  }
  /**
   * Gives a one-time password to everyone who has none. Returns [{ id, name, password }].
   * A password belongs to a person, not to an id: if an id now has another name, its old password and browsers no longer count.
   * fresh: the tool is being set up again, so everybody starts over.
   */
  async function firstPasswords(people, fresh) {
    if (fresh) change(c => { delete c.passwords; delete c.temporary; delete c.devices; delete c.owners; });
    // The first start of a version that knows names: passwords left behind by people who were removed earlier must not wait for the next holder of their id.
    if (!load().owners) change(c => { for (const k of ["passwords", "temporary", "devices"]) for (const id of Object.keys(c[k] || {})) if (!people.some(p => p.id === id)) delete c[k][id]; });
    const now = load(), owners = now.owners || {}, other = people.filter(p => owners[p.id] !== undefined && owners[p.id] !== p.name);
    if (other.length || people.some(p => owners[p.id] !== p.name)) change(c => {
      for (const p of other) for (const k of ["passwords", "temporary", "devices"]) if (c[k]) delete c[k][p.id];
      c.owners = { ...c.owners, ...Object.fromEntries(people.map(p => [p.id, p.name])) };
    });
    const out = [], known = load().passwords || {};
    for (const p of people) if (!known[p.id]) { const password = oneTime(); await set(p.id, password, true); out.push({ id: p.id, name: p.name, password }); }
    return out;
  }
  // A browser someone has logged in with gets a mark of its own. Wrong guesses by strangers then can't keep that browser out,
  // even when the server sees every visitor under one address. Only the mark's fingerprint is stored.
  const print = d => crypto.createHash("sha256").update(d).digest("hex");
  const knows = (id, d) => typeof d === "string" && d.length === 64 && ((load().devices || {})[id] || []).includes(print(d));
  function remember(id) { const d = crypto.randomBytes(32).toString("hex"); change(c => { c.devices = { ...c.devices, [id]: [...((c.devices || {})[id] || []), print(d)].slice(-10) }; }); return d; }
  return { load, change, set, firstPasswords, knows, remember };
}

function accounts(dir, people) {
  const store = open(dir), sessions = new Map(), fails = new Map();
  const drop = (id, except) => { for (const [t, s] of sessions) if (s.id === id && t !== except) sessions.delete(t); };
  const recent = key => { const l = (fails.get(key) || []).filter(t => Date.now() - t < 15 * 60e3); l.length ? fails.set(key, l) : fails.delete(key); return l; };
  const who = m => ({ id: m.id, name: m.name, admin: m.admin });

  // Counted per visitor address, so a stranger can't lock the members out: 5 wrong passwords for one name, or 20 in all, within 15 minutes.
  function check(ip, id) {
    const a = recent(`${ip} ${id}`), b = recent(ip), l = a.length >= 5 ? a : b.length >= 20 ? b : null;
    if (l) throw new Refuse(429, `Too many failed attempts. Try again in ${Math.ceil((l[0] + 15 * 60e3 - Date.now()) / 60e3)} minutes.`);
  }
  function failed(ip, id) {
    if (fails.size > 20000) fails.clear();
    for (const k of [ip, ...(id ? [`${ip} ${id}`] : [])]) fails.set(k, [...recent(k), Date.now()]);
  }
  async function login(ip, id, pw, device) {
    const m = people.find(p => p.id === id);                           // a name nobody has is never stored
    const known = !!m && store.knows(m.id, device); if (known) ip = "browser " + device;
    check(ip, m ? m.id : "");
    failed(ip, m && m.id);                                             // counted before the check, so many tries at once don't slip through
    const cfg = store.load(), stored = m && cfg.passwords && cfg.passwords[m.id];
    let ok = false;
    if (stored && typeof pw === "string" && pw.length <= 1000) {
      if (String(stored).startsWith("scrypt$")) { const [, salt, h] = stored.split("$"); ok = crypto.timingSafeEqual(await scrypt(pw, Buffer.from(salt, "hex")), Buffer.from(h, "hex")); }
      else {                                                           // saved as plain text by a very old version
        const sha = x => crypto.createHash("sha256").update(String(x)).digest();
        ok = crypto.timingSafeEqual(sha(pw), sha(stored)); if (ok) await store.set(m.id, pw, false, stored);
      }
    }
    if (!ok) { await new Promise(r => setTimeout(r, 1000)); throw new Refuse(401, "Incorrect password."); }
    fails.delete(`${ip} ${m.id}`); const l = recent(ip); l.pop(); l.length ? fails.set(ip, l) : fails.delete(ip);
    // Checking takes a moment. If the password was reset or changed meanwhile, the old one no longer opens anything.
    const after = store.load(); if (String(stored).startsWith("scrypt$") && after.passwords[m.id] !== stored) throw new Refuse(401, "Incorrect password.");
    const token = crypto.randomBytes(32).toString("hex"), now = Date.now(), choose = !!(after.temporary && after.temporary[m.id]);
    sessions.set(token, { ...who(m), choose, at: now, used: now });
    return { token, user: who(m), choose, device: known ? device : store.remember(m.id) };
  }
  function session(token) {
    const s = typeof token === "string" && sessions.get(token); if (!s) return null;
    const now = Date.now(); if (now - s.used > IDLE || now - s.at > LONGEST) { sessions.delete(token); return null; }
    s.used = now; return s;
  }
  setInterval(() => { for (const t of sessions.keys()) { const s = sessions.get(t); if (Date.now() - s.used > IDLE) sessions.delete(t); } for (const k of fails.keys()) recent(k); }, 600e3).unref();
  return {
    store, login, session, logout: t => sessions.delete(t),
    async choose(token, pw) {
      const s = session(token);
      if (typeof pw !== "string" || pw.length < MIN_PASSWORD || pw.length > 1000) throw new Refuse(400, `Use at least ${MIN_PASSWORD} characters.`);
      const old = (store.load().passwords || {})[s.id];
      if (old && String(old).startsWith("scrypt$")) { const [, salt, h] = old.split("$"); if (crypto.timingSafeEqual(await scrypt(pw, Buffer.from(salt, "hex")), Buffer.from(h, "hex"))) throw new Refuse(400, "Choose a password other than the one you have."); }
      await store.set(s.id, pw, false, old); s.choose = false; drop(s.id, token);      // logs out everyone else who used the old one
    },
    async reset(id) { const pw = oneTime(); await store.set(id, pw, true); store.change(c => { if (c.devices) delete c.devices[id]; }); drop(id); for (const k of fails.keys()) if (k.endsWith(" " + id)) fails.delete(k); return pw; },
  };
}
/** Internal votes carry the voter's name, because an id can get another person. Gives a name to those saved without one. */
function nameVotes(dir, nameOf) {
  let files = []; try { files = require("node:fs").readdirSync(dir).filter(f => f.endsWith(".json")); } catch { /* no votes yet */ }
  for (const f of files) {
    let v; try { v = readJsonFile(path.join(dir, f)); } catch { continue; }       // damaged: said when the draft is opened
    let n = 0; for (const [id, x] of Object.entries(v || {})) if (x && typeof x === "object" && x.name === undefined) { x.name = nameOf(id); n++; }
    if (n) writeFile(path.join(dir, f), JSON.stringify(v, null, 2));
  }
}
module.exports = { nameVotes, accounts, open, oneTime, MIN_PASSWORD };
