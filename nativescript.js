// Native scripts (multi-signature hot credentials) in cardano-cli's JSON form:
//   { "type": "sig", "keyHash": "<56 hex>" }
//   { "type": "all" | "any", "scripts": [ … ] }
//   { "type": "atLeast", "required": n, "scripts": [ … ] }
//   { "type": "before" | "after", "slot": n }          time locks
// The hash is blake2b-224 of 0x00 + the script's CBOR, the same as `cardano-cli hash script`.
"use strict";
const { blake2b224 } = require("./blake2b");

function check(s, where = "script") {
  if (!s || typeof s !== "object") throw new Error(`${where} is not an object`);
  switch (s.type) {
    case "sig":
      if (!/^[0-9a-f]{56}$/.test(String(s.keyHash || ""))) throw new Error(`${where}: keyHash must be 56 hex characters`);
      return;
    case "all": case "any": case "atLeast":
      if (!Array.isArray(s.scripts) || !s.scripts.length) throw new Error(`${where}: "${s.type}" needs a non-empty scripts list`);
      if (s.type === "atLeast" && !(Number.isInteger(s.required) && s.required >= 1 && s.required <= s.scripts.length))
        throw new Error(`${where}: "required" must be between 1 and ${s.scripts.length}`);
      s.scripts.forEach((x, i) => check(x, `${where}.scripts[${i}]`));
      return;
    case "before": case "after":
      if (!Number.isInteger(s.slot) || s.slot < 0) throw new Error(`${where}: "${s.type}" needs a slot number`);
      return;
    default:
      throw new Error(`${where}: unknown type "${s.type}"`);
  }
}

// CBOR, only what native scripts use: unsigned integers, byte strings, arrays.
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  if (n < 0x100000000) { const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b; }
  const b = Buffer.alloc(9); b[0] = (major << 5) | 27; b.writeBigUInt64BE(BigInt(n), 1); return b;
}
function toCbor(s) {
  const arr = items => Buffer.concat([head(4, items.length), ...items]);
  const uint = n => head(0, n);
  const list = xs => arr(xs.map(toCbor));
  switch (s.type) {
    case "sig": { const k = Buffer.from(s.keyHash, "hex"); return arr([uint(0), Buffer.concat([head(2, k.length), k])]); }
    case "all": return arr([uint(1), list(s.scripts)]);
    case "any": return arr([uint(2), list(s.scripts)]);
    case "atLeast": return arr([uint(3), uint(s.required), list(s.scripts)]);
    case "after": return arr([uint(4), uint(s.slot)]);      // invalid before
    case "before": return arr([uint(5), uint(s.slot)]);     // invalid hereafter
  }
}

const hash = s => blake2b224(Buffer.concat([Buffer.from([0]), toCbor(s)]));

function keyHashes(s, out = []) {
  if (s.type === "sig") { if (!out.includes(s.keyHash)) out.push(s.keyHash); }
  else if (s.scripts) s.scripts.forEach(x => keyHashes(x, out));
  return out;
}

// Ledger semantics: "after" needs the transaction's lower bound >= slot, "before" needs its upper bound <= slot.
function satisfied(s, signers, lower = null, upper = null) {
  switch (s.type) {
    case "sig": return signers.includes(s.keyHash);
    case "all": return s.scripts.every(x => satisfied(x, signers, lower, upper));
    case "any": return s.scripts.some(x => satisfied(x, signers, lower, upper));
    case "atLeast": return s.scripts.filter(x => satisfied(x, signers, lower, upper)).length >= s.required;
    case "after": return lower !== null && lower >= s.slot;
    case "before": return upper !== null && upper <= s.slot;
  }
}

const subsets = (arr, k) => k === 0 ? [[]] : arr.flatMap((x, i) => subsets(arr.slice(i + 1), k - 1).map(r => [x, ...r]));

// The validity interval for a vote transaction built at slot `tip`: a lower bound (tip) only if the script has an
// "after" lock, an upper bound only if it has a "before" lock (the earliest one still ahead). Without locks, none.
function validity(s, tip) {
  const locks = [];
  (function walk(x) { if (x.type === "before" || x.type === "after") locks.push(x); (x.scripts || []).forEach(walk); })(s);
  const ahead = locks.filter(l => l.type === "before" && l.slot > tip).map(l => l.slot);
  return { lower: locks.some(l => l.type === "after") ? tip : null, upper: ahead.length ? Math.min(...ahead) : null };
}

// The smallest signer sets that satisfy the script within the given interval (all sets of the smallest size).
function minimalSigners(s, lower = null, upper = null) {
  const keys = keyHashes(s);
  for (let k = 0; k <= keys.length; k++) {
    const ok = subsets(keys, k).filter(set => satisfied(s, set, lower, upper));
    if (ok.length) return { size: k, sets: ok };
  }
  return { size: Infinity, sets: [] };
}

module.exports = { check, toCbor, hash, keyHashes, satisfied, validity, minimalSigners };
