// First-run setup. Runs instead of the tool while there is no settings.json:
//   GET  /setup                 the setup page (setup.html)
//   GET  /api/setup/status      environment status: IPFS provider, fee wallet, Discord (set or not; never the values)
//   POST /api/setup/detect      { network, koiosUrl, cold }  → the member's hot credential and its type, read from the chain
//   POST /api/setup/save        { settings }                 → checks, writes settings.json, starts the tool
// Every /api/setup call needs the setup token printed in the server log (or SETUP_TOKEN), so a fresh
// deployment can't be configured by whoever finds it first. A SETUP_TOKEN shorter than 12 characters is ignored. Secrets are never entered here.
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { NETWORKS, validate, savePath } = require("./settings");
const ns = require("./nativescript");
const { majority } = require("./offline.js");
const { Refuse, HOST, shownHost, readJson, json, page, serve, writeFile } = require("./web");
const accounts = require("./accounts");

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function bech32Decode(s) {
  const m = /^([a-z_]+)1([02-9ac-hj-np-z]+)$/.exec(String(s).trim().toLowerCase());
  if (!m) return null;
  const data = [...m[2]].map(c => CHARSET.indexOf(c)).slice(0, -6);
  const out = []; let acc = 0, bits = 0;
  for (const v of data) { acc = ((acc << 5) | v) & 0xffffff; bits += 5; while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); } }
  return { hrp: m[1], bytes: Buffer.from(out) };
}

// The cold credential as 56 hex: accepts hex, or a CIP-129 cc_cold1… (header 0x12 key / 0x13 script), or a legacy cc_cold1….
function coldHex(input) {
  const s = String(input || "").trim().toLowerCase();
  if (/^[0-9a-f]{56}$/.test(s)) return { hex: s, script: null };
  const d = bech32Decode(s);
  if (!d || !d.hrp.startsWith("cc_cold")) throw new Error("Give the cold credential as 56 hex characters or as cc_cold1…");
  if (d.bytes.length === 29) return { hex: d.bytes.subarray(1).toString("hex"), script: (d.bytes[0] & 0x0f) === 3 };
  if (d.bytes.length === 28) return { hex: d.bytes.toString("hex"), script: d.hrp === "cc_cold_script" };
  throw new Error("That cc_cold1… value has an unexpected length.");
}

function koiosBase(network, koiosUrl) {
  const net = NETWORKS[network];
  if (!net) throw new Error(`Unknown network "${network}".`);
  if (network === "devnet" && koiosUrl) {
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(koiosUrl)) throw new Error("The devnet's Koios URL must be on this machine (http://127.0.0.1:…).");
    return koiosUrl.replace(/\/+$/, "");
  }
  return net.koios;
}

async function kget(base, p) {
  const r = await fetch(base + p, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Koios ${p.split("?")[0]}: HTTP ${r.status}`);
  return r.json();
}
async function kpost(base, p, body) {
  const r = await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Koios ${p}: HTTP ${r.status}`);
  return r.json();
}

function hotBech32(hex, script) {
  const data = [script ? 3 : 2, ...Buffer.from(hex, "hex")];
  const five = []; let acc = 0, bits = 0;
  for (const b of data) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; five.push((acc >> bits) & 31); } }
  if (bits) five.push((acc << (5 - bits)) & 31);
  const hrp = "cc_hot", G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const polymod = vals => { let c = 1; for (const v of vals) { const t = c >> 25; c = ((c & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((t >> i) & 1) c ^= G[i]; } return c; };
  const exp = [...[...hrp].map(c => c.charCodeAt(0) >> 5), 0, ...[...hrp].map(c => c.charCodeAt(0) & 31)];
  const mod = polymod([...exp, ...five, 0, 0, 0, 0, 0, 0]) ^ 1;
  return hrp + "1" + [...five, ...[0, 1, 2, 3, 4, 5].map(i => (mod >> (5 * (5 - i))) & 31)].map(v => CHARSET[v]).join("");
}

// Is a bech32 address's payment part a script? (Shelley header types 1, 3, 5, 7.)
const scriptAddress = a => { const d = bech32Decode(a); return !!d && d.hrp.startsWith("addr") && ((d.bytes[0] >> 4) & 1) === 1; };

// The voting group in a credential-manager hot NFT's datum.
async function nftGroup(base, address, unit) {
  const utxos = await kpost(base, "/address_utxos", { _addresses: [address], _extended: true });
  const u = utxos.find(x => (x.asset_list || []).some(a => a.policy_id + a.asset_name === unit));
  if (!u) throw new Error("The hot NFT is not at that address.");
  const list = ((u.inline_datum || {}).value || {}).list || [];
  const all = list.map(m => m.fields[0].bytes), keyHashes = [...new Set(all)];
  if (!keyHashes.length || !keyHashes.every(k => /^[0-9a-f]{56}$/.test(k))) throw new Error("The hot NFT's datum does not list a voting group.");
  return { keyHashes, threshold: majority(keyHashes.length), doubled: all.length - keyHashes.length };
}

// Everything the setup page can learn from the chain about one CC member.
async function detect({ network, koiosUrl, cold, hotNftAddress, hotNftUnit, script: given }) {
  const base = koiosBase(network, koiosUrl);
  const c = coldHex(cold);
  const info = (await kget(base, "/committee_info"))[0] || { members: [] };
  const m = (info.members || []).find(x => x.cc_cold_hex === c.hex);
  if (!m) return { found: false, coldHex: c.hex, note: `No committee member with this cold credential on ${network}. Check the value and the network.` };
  const out = { found: true, coldHex: c.hex, coldScript: !!m.cc_cold_has_script, status: m.status, expiration: m.expiration_epoch ?? null,
                hotHex: m.cc_hot_hex || null, hotScript: !!m.cc_hot_has_script, type: null, keyHashes: [], threshold: null, notes: [] };
  if (!m.cc_hot_hex) { out.notes.push("No hot credential is authorised yet. Authorise one, then run this again."); return out; }

  if (!m.cc_hot_has_script) {
    Object.assign(out, { type: "single-key", keyHashes: [m.cc_hot_hex], threshold: 1 });
    out.notes.push("The hot credential is one key. Its holder signs every vote.");
    return out;
  }

  let script = null;
  try { script = (await kpost(base, "/script_info", { _script_hashes: [m.cc_hot_hex] }))[0] || null; } catch {}
  if (given && !(script && script.type === "timelock")) {      // a native script pasted by the operator
    let s;
    try { s = typeof given === "string" ? JSON.parse(given) : given; ns.check(s); }
    catch (e) { throw new Error(`The native script you gave is not valid: ${e.message}`); }
    if (ns.hash(s) !== m.cc_hot_hex) throw new Error(`The native script you gave hashes to ${ns.hash(s)}, not to the hot credential ${m.cc_hot_hex}.`);
    script = { type: "timelock", value: s };
  }
  if (script && script.type === "timelock" && script.value) {
    const s = typeof script.value === "string" ? JSON.parse(script.value) : script.value;
    ns.check(s);
    if (ns.hash(s) !== m.cc_hot_hex) throw new Error("The native script read from the chain does not hash to the hot credential.");
    const tip = Number((await kget(base, "/tip"))[0].abs_slot);
    const { lower, upper } = ns.validity(s, tip);             // time locks are judged at the current slot
    const min = ns.minimalSigners(s, lower, upper);
    Object.assign(out, { type: "native-script", script: s, keyHashes: ns.keyHashes(s), threshold: min.sets.length ? min.size : null });
    const places = x => x.type === "sig" ? 1 : (x.scripts || []).reduce((n, y) => n + places(y), 0);
    if (places(s) !== out.keyHashes.length) out.notes.push("Careful: the same key is in this script more than once, so one person's signature can count several times.");
    if (!min.sets.length) out.notes.push("No set of signers can satisfy this script now: check its time locks.");
    else out.notes.push(`The hot credential is a native script with ${out.keyHashes.length} keys; ${min.size} must sign`
      + (upper !== null ? ` (votes must be submitted before slot ${upper})` : "") + ".");
    return out;
  }

  // A Plutus script: is it Intersect's credential-manager? Look for the hot NFT in the member's last vote,
  // or use the address and unit the operator gives.
  let addr = hotNftAddress, unit = hotNftUnit;
  if (!addr || !unit) {
    try {
      const votes = await kget(base, `/committee_votes?_cc_hot_id=${hotBech32(m.cc_hot_hex, true)}&order=block_time.desc&limit=1`);
      const txHash = votes[0] && votes[0].vote_tx_hash;
      if (txHash) {
        const [tx] = await kpost(base, "/tx_info", { _tx_hashes: [txHash], _inputs: false, _metadata: false, _assets: true, _withdrawals: false,
                                                      _certs: false, _scripts: false, _bytecode: false, _governance: false });
        const nft = (tx.outputs || []).find(o => scriptAddress(o.payment_addr.bech32) && (o.asset_list || []).length === 1 && o.asset_list[0].quantity === "1");
        if (nft) { addr = nft.payment_addr.bech32; unit = nft.asset_list[0].policy_id + nft.asset_list[0].asset_name; }
      }
    } catch {}
  }
  if (addr && unit) {
    try {
      const g = await nftGroup(base, addr, unit);
      Object.assign(out, { type: "credential-manager", hotNftAddress: addr, hotNftUnit: unit, keyHashes: g.keyHashes, threshold: g.threshold });
      out.notes.push(`Credential-manager hot NFT found. Its voting group has ${g.keyHashes.length} keys; ${g.threshold} must sign.`);
      if (g.doubled) out.notes.push("Careful: one key holds more than one place in this group, so fewer people than it looks can decide.");
      return out;
    } catch (e) { out.notes.push(`Hot NFT check failed: ${e.message}`); }
  }
  if (!script) {                 // nothing on chain shows the script yet (it has never voted)
    out.type = "script-unknown";
    out.notes.push("The hot credential is a script the chain has not shown yet (it has not voted). Paste its native script, or give the credential-manager hot NFT's address and unit.");
    return out;
  }
  out.type = "plutus-unknown";
  out.notes.push("The hot credential is a Plutus script. If it is Intersect's credential-manager, give the hot NFT's address and unit (it is found automatically once the member has voted). Other Plutus scripts are not supported yet.");
  return out;
}

function envStatus(network) {
  const filebase = !!(process.env.FILEBASE_KEY && process.env.FILEBASE_SECRET && process.env.FILEBASE_BUCKET);
  return {
    ipfs: network === "devnet" ? "devnet: the Sandbox's local store" : filebase && process.env.PINATA_JWT ? "Filebase and Pinata" : filebase ? "Filebase" : process.env.PINATA_JWT ? "Pinata" : null,
    feeWallet: !!(process.env.FEE_SKEY || process.env.TINGVARD_FEE_SKEY),
    discord: !!(process.env.DISCORD_WEBHOOK || process.env.TINGVARD_DISCORD_WEBHOOK),
    savePath: savePath(),
  };
}

let saving = false;                                              // two saves at once would give everyone two different passwords
// Build, check and save settings.json. The chain is asked again so what is saved matches it.
async function save(body) {
  const s = body.settings || {};
  const v = validate(s);                                       // throws on the first problem
  if (v.network !== "devnet") delete s.defaultPassword;           // nobody shares a password; see accounts.js
  const d = await detect({ network: v.network, koiosUrl: s.koiosUrl, cold: v.coldHex, script: v.credential.script || undefined,
                           hotNftAddress: v.credential.hotNftAddress, hotNftUnit: v.credential.hotNftUnit });
  if (!d.found) throw new Error(d.note);
  if (d.type !== v.credential.type) throw new Error(`The chain says the hot credential is ${d.type || "not authorised"}, not ${v.credential.type}.`);
  if (d.type === "native-script" && ns.hash(v.credential.script) !== d.hotHex) throw new Error("The native script does not match the hot credential.");
  if (d.type === "native-script" && d.threshold === null) throw new Error("No set of signers can satisfy the native script now (check its time locks).");
  const file = savePath();
  if (saving) throw new Error("The setup is being saved in another window.");
  if (fs.existsSync(file)) throw new Error(`${file} already exists; delete it first to run the setup again.`);
  saving = true; try {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = process.env.DATA_DIR || path.join(__dirname, "data"); fs.mkdirSync(data, { recursive: true });
  // Nobody keeps a login from an earlier setup: an id can belong to someone else now. This comes first, so no old login can be left behind.
  const first = await accounts.open(data).firstPasswords(v.testPassword ? [] : v.people, true);
  accounts.nameVotes(path.join(data, "votes"), () => "");             // nor do internal votes pass to someone else
  writeFile(file, JSON.stringify(s, null, 2) + "\n");
  return { file, passwords: v.testPassword ? [] : first };
  } finally { saving = false; }
}

function start(port, onSaved) {
  const token = String(process.env.SETUP_TOKEN || "").length >= 12 ? process.env.SETUP_TOKEN : crypto.randomBytes(12).toString("hex");
  const server = serve(async (req, res, url) => {
    if (req.method === "GET" && (url.pathname === "/setup" || url.pathname === "/setup.html")) { page(res, path.join(__dirname, "setup.html")); return; }
    if (!url.pathname.startsWith("/api/setup/")) { res.writeHead(302, { Location: "/setup" }); res.end(); return; }
    const a = Buffer.from(String(req.headers["x-token"] || "")), b = Buffer.from(token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Refuse(401, "Wrong or missing setup token. It is printed in the server log when the server starts.");
    const route = `${req.method} ${url.pathname.slice("/api/setup/".length)}`, body = req.method === "POST" ? await readJson(req, 200e3) : {};
    try {
      if (route === "GET status") { json(res, 200, envStatus(url.searchParams.get("network") || "mainnet")); return; }
      if (route === "POST detect") { json(res, 200, await detect(body)); return; }
      if (route === "POST save") {
        const { file, passwords } = await save(body);
        res.on("finish", () => { server.close(() => onSaved()); setTimeout(() => server.closeAllConnections(), 300); });   // the passwords must arrive before the restart
        json(res, 200, { ok: true, file, passwords });
        console.log(`\n  ✅  Settings saved to ${file}. Starting the tool…`);
        return;
      }
    } catch (e) { throw e instanceof Refuse ? e : new Refuse(400, e.message); }
    throw new Refuse(404, "Unknown setup call");
  });
  server.listen(port, HOST, () => {
    console.log(`\n  🛠   No settings yet: setup page on http://${shownHost}:${port}/setup?token=${token}`);
    console.log(`      (Open it with the token. On a hosted server, take the token from this log.)\n`);
  });
}

module.exports = { start, detect, save, coldHex };

// Command line, for setting up without the browser (e.g. by an AI assistant; see AGENTS.md):
//   node setup.js detect <mainnet|preprod|devnet> <cold credential> [--script <file>] [--nft-address <addr> --nft-unit <hex>] [--koios <url>]
//   node setup.js save <settings draft .json>        checks it against the chain, then writes settings.json (see savePath)
if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2);
  const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  (async () => {
    if (cmd === "detect" && args[0] && args[1]) {
      const script = opt("--script") ? JSON.parse(fs.readFileSync(opt("--script"), "utf8")) : undefined;
      console.log(JSON.stringify(await detect({ network: args[0], cold: args[1], koiosUrl: opt("--koios"), script,
        hotNftAddress: opt("--nft-address"), hotNftUnit: opt("--nft-unit") }), null, 2));
    } else if (cmd === "save" && args[0]) {
      const { file, passwords } = await save({ settings: JSON.parse(fs.readFileSync(args[0], "utf8")) });
      console.log(`Saved ${file}. Start the tool with: npm start`);
      if (passwords.length) console.log("\nOne-time passwords, shown only now. Give each person theirs; they choose their own at the first login:\n" + passwords.map(p => `  ${p.name}: ${p.password}`).join("\n"));
    } else {
      console.log("Usage:\n  node setup.js detect <mainnet|preprod|devnet> <cold credential> [--script <file>] [--nft-address <addr> --nft-unit <hex>] [--koios <url>]\n  node setup.js save <settings draft .json>");
      process.exitCode = 2;
    }
  })().catch(e => { console.error("Error: " + e.message); process.exitCode = 1; });
}
