// The tool's own small wallet, used only to pay the fee (and collateral) of the member's vote transactions.
// It cannot vote by itself: a vote also needs the signatures the member's hot credential requires.
//
// The key is read from FEE_SKEY (or the older TINGVARD_FEE_SKEY) (the cborHex of a cardano-cli payment .skey, "5820…") if set;
// otherwise the tool creates one the first time it is needed and keeps it in DATA_DIR/fee-wallet.json
// (Render's persistent disk). The key is never sent to the page or written to the repository.
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { blake2b224 } = require("./votepackage");

const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

// ── Bech32 encoding ─────────────────────────────────────────────────────────────────────────────
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) { const top = chk >> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= GEN[i]; }
  return chk;
}
function bech32Encode(hrp, bytes) {
  const data = []; let acc = 0, bits = 0;
  for (const b of bytes) { acc = ((acc << 8) | b) & 0xffffff; bits += 8; while (bits >= 5) { bits -= 5; data.push((acc >> bits) & 31); } }
  if (bits) data.push((acc << (5 - bits)) & 31);
  const hrpx = [...[...hrp].map(c => c.charCodeAt(0) >> 5), 0, ...[...hrp].map(c => c.charCodeAt(0) & 31)];
  const mod = polymod([...hrpx, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = [0, 1, 2, 3, 4, 5].map(i => (mod >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...check].map(v => CHARSET[v]).join("");
}

// ── Key ─────────────────────────────────────────────────────────────────────────────────────────
function seedFromEnv() {
  const v = String(process.env.FEE_SKEY || process.env.TINGVARD_FEE_SKEY || "").trim();
  if (!v) return null;
  const hex = v.startsWith("{") ? JSON.parse(v).cborHex : v;
  const b = Buffer.from(hex.replace(/^5820/, ""), "hex");
  if (b.length !== 32) throw new Error("FEE_SKEY must be a payment .skey cborHex (5820 + 32 bytes).");
  return b;
}

function loadWallet(dataDir) {
  let seed = seedFromEnv(), source = "FEE_SKEY";
  if (!seed) {
    const file = path.join(dataDir, "fee-wallet.json");
    if (fs.existsSync(file)) seed = Buffer.from(JSON.parse(fs.readFileSync(file, "utf-8")).seed, "hex");
    else {
      seed = crypto.randomBytes(32);
      require("./web").writeFile(file, JSON.stringify({ seed: seed.toString("hex"), createdAt: new Date().toISOString(),
        note: "Fee wallet of Countersign. Keep only a small amount of ada here." }, null, 2), { mode: 0o600 });
    }
    source = "data disk";
  }
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const vkey = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(12);
  const keyHash = blake2b224(vkey);
  const { settings } = require("./settings");   // enterprise address: header 0x61 on mainnet, 0x60 on test networks
  const address = bech32Encode(settings.addrHrp, Buffer.concat([Buffer.from([0x60 | settings.networkId]), Buffer.from(keyHash, "hex")]));
  return {
    address, keyHash, source,
    // A key witness for a transaction ID (hex): { vkey, sig, keyHash } as votetx.assemble expects.
    witness(txIdHex) { return { vkey, sig: crypto.sign(null, Buffer.from(txIdHex, "hex"), privateKey), keyHash }; },
  };
}

module.exports = { loadWallet, bech32Encode };
