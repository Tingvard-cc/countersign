// Settings for one CC member: who it is, its people, its network and its hot credential.
// Read once at start from SETTINGS_FILE, or <DATA_DIR>/settings.json, or ./settings.json.
// Secrets (IPFS keys, the fee wallet key, the Discord webhook) never go here: they stay in the environment.
const fs = require("fs");
const path = require("path");

const NETWORKS = {
  mainnet: { koios: "https://api.koios.rest/api/v1", explorer: "https://cardanoscan.io", addrHrp: "addr", networkId: 1 },
  preprod: { koios: "https://preprod.koios.rest/api/v1", explorer: "https://preprod.cardanoscan.io", addrHrp: "addr_test", networkId: 0 },
  // A local test network: the Sandbox ledger behind devnet/koios.py (see devnet/README.md). koiosUrl sets the address.
  devnet:  { koios: "http://127.0.0.1:3470/api/v1", explorer: "http://127.0.0.1:3470/explorer", addrHrp: "addr_test", networkId: 0 },
};
const CREDENTIAL_TYPES = ["credential-manager", "single-key", "native-script"];   // other Plutus scripts: a later phase

function settingsFile() {
  if (process.env.SETTINGS_FILE) return process.env.SETTINGS_FILE;
  const base = process.env.DATA_DIR || path.join(__dirname, "data");
  for (const f of [path.join(base, "settings.json"), path.join(__dirname, "settings.json")]) if (fs.existsSync(f)) return f;
  return null;
}

function fail(msg) {
  console.error(`\n  Settings problem: ${msg}\n  Fix the file, or delete it and run the setup page again.\n`);
  process.exit(1);
}

// Check a settings object and return the normalised settings. Throws an Error naming the first problem.
function validate(s) {
  const no = msg => { throw new Error(msg); };
  const hex56 = x => /^[0-9a-f]{56}$/.test(String(x || ""));
  const m = s.member || {};
  if (!m.name) no("member.name is missing.");
  if (!hex56(m.coldCredentialHex)) no("member.coldCredentialHex must be the 56-character hex of the CC cold credential.");
  const net = NETWORKS[s.network || "mainnet"];
  if (!net) no(`network must be one of: ${Object.keys(NETWORKS).join(", ")}.`);
  // What the chain service says decides what gets signed, so only the local test network may use another one.
  if (s.koiosUrl && (s.network !== "devnet" || !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/\S*)?$/.test(s.koiosUrl))) no("koiosUrl is only for the devnet, on this machine (http://127.0.0.1:…). Remove it.");

  const people = Array.isArray(s.people) ? s.people : [];
  if (!people.length) no("people is empty: list everyone who uses the tool.");
  const ids = new Set();
  for (const p of people) {
    if (!p.id || !/^[a-z0-9-]+$/.test(p.id)) no(`person id "${p.id}" must be lower-case letters, digits or hyphens.`);
    if (ids.has(p.id)) no(`person id "${p.id}" is used twice.`);
    ids.add(p.id);
    if (!p.name) no(`person "${p.id}" has no name.`);
    if (p.keyHash && !hex56(p.keyHash)) no(`person "${p.id}": keyHash must be 56 hex characters.`);
  }
  if (!people.some(p => p.admin)) no("at least one person must be an administrator.");

  const c = s.credential || {};
  if (!CREDENTIAL_TYPES.includes(c.type)) no(`credential.type "${c.type}" is not supported yet. Supported: ${CREDENTIAL_TYPES.join(", ")}.`);
  if (c.type === "credential-manager") {
    if (!/^addr/.test(c.hotNftAddress || "")) no("credential.hotNftAddress (the hot NFT's script address) is missing.");
    if (!/^[0-9a-f]{56,120}$/.test(c.hotNftUnit || "")) no("credential.hotNftUnit (policy ID + asset name, hex) is missing.");
    if (!c.hotNftAddress.startsWith(net.addrHrp + "1")) no(`credential.hotNftAddress is not a ${s.network || "mainnet"} address.`);
  }
  if (c.type === "native-script") {
    try { require("./nativescript").check(c.script); }
    catch (e) { no(`credential.script (the hot credential's native script, in cardano-cli's JSON form): ${e.message}.`); }
  }

  return {
    name: m.name,
    authorName: m.authorName || m.name,
    coldHex: m.coldCredentialHex,
    signatureCid: m.signatureCid || "",
    network: s.network || "mainnet",
    ...net,
    ...(s.koiosUrl ? { koios: String(s.koiosUrl).replace(/\/+$/, "") } : {}),
    // On the devnet, uploads go to the Sandbox's local IPFS store (served next to the Koios API), never to a real provider.
    localIpfs: (s.network || "mainnet") === "devnet" ? new URL(s.koiosUrl || net.koios).origin : null,
    people: people.map(p => ({ id: p.id, name: p.name, admin: !!p.admin, keyHash: p.keyHash || null })),
    // Test network only: one password for everyone. Elsewhere each person gets their own one-time password (accounts.js).
    testPassword: s.network === "devnet" && String(s.defaultPassword || "").length >= 6 ? String(s.defaultPassword) : null,
    credential: {
      type: c.type,
      hotFallback: hex56(c.hotFallbackHex) ? { hex: c.hotFallbackHex, script: c.hotFallbackIsScript !== false } : null,
      hotNftAddress: c.hotNftAddress,
      hotNftUnit: c.hotNftUnit,
      script: c.type === "native-script" ? c.script : null,
    },
  };
}

// Where the setup page saves: SETTINGS_FILE if set, else <DATA_DIR or ./data>/settings.json.
const savePath = () => process.env.SETTINGS_FILE || path.join(process.env.DATA_DIR || path.join(__dirname, "data"), "settings.json");

// null when there is no settings file yet: the server then runs the setup page (setup.js).
function load() {
  const file = settingsFile();
  if (!file || !fs.existsSync(file)) return null;
  let s;
  try { s = JSON.parse(fs.readFileSync(file, "utf-8")); } catch (e) { fail(`${file} is not valid JSON: ${e.message}`); }
  try { return { file, ...validate(s) }; } catch (e) { fail(`${file}: ${e.message}`); }
}

const settings = load();
const txUrl = hash => `${settings.explorer}/transaction/${hash}`;
module.exports = { settings, txUrl, NETWORKS, CREDENTIAL_TYPES, validate, savePath };
