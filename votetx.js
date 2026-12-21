// Builds a credential-manager member's vote transaction (hot NFT) from chain data, without signing it.
// The layout mirrors the transactions the credential-manager CLI produced on mainnet:
//   inputs      hot NFT UTxO (spent with redeemer Constr 7 []) + one administrator UTxO for the fee
//   outputs     hot NFT back to its script address, same value, same inline datum; change to the administrator
//   collateral  an administrator UTxO, with collateral return and total collateral
//   required    the voting-group members who will sign (a majority of the group)
//   votes       one voter (the hot credential script), one procedure per governance action
//   witnesses   the two Plutus V3 scripts (hot NFT lock, hot credential), redeemers spend#0 and vote#0 ({})
// Nothing here signs or submits.
"use strict";
const { blake2b224, blake2b256, HOT_NFT_ADDR, HOT_NFT_UNIT, KOIOS, votingGroup } = require("./votepackage");
const { settings: SETTINGS } = require("./settings");
const ns = require("./nativescript");
const NAME = SETTINGS.name;

// ── Minimal CBOR (RFC 8949) ─────────────────────────────────────────────────────────────────────
class Tag { constructor(tag, value) { this.tag = tag; this.value = value; } }
class Raw { constructor(bytes) { this.bytes = bytes; } }           // pre-encoded CBOR, copied as is
class CMap { constructor(entries) { this.entries = entries; } }   // ordered map: [[key, value], ...]
const set = arr => new Tag(258, arr);

function head(major, n) {
  n = BigInt(n);
  const m = major << 5;
  if (n < 24n) return Buffer.from([m | Number(n)]);
  if (n < 0x100n) return Buffer.from([m | 24, Number(n)]);
  if (n < 0x10000n) { const b = Buffer.alloc(3); b[0] = m | 25; b.writeUInt16BE(Number(n), 1); return b; }
  if (n < 0x100000000n) { const b = Buffer.alloc(5); b[0] = m | 26; b.writeUInt32BE(Number(n), 1); return b; }
  const b = Buffer.alloc(9); b[0] = m | 27; b.writeBigUInt64BE(n, 1); return b;
}
function enc(x) {
  if (x instanceof Raw) return x.bytes;
  if (x === true) return Buffer.from([0xf5]);
  if (x === false) return Buffer.from([0xf4]);
  if (x === null) return Buffer.from([0xf6]);
  if (typeof x === "number" || typeof x === "bigint") {
    const n = BigInt(x);
    return n >= 0n ? head(0, n) : head(1, -1n - n);
  }
  if (Buffer.isBuffer(x)) return Buffer.concat([head(2, x.length), x]);
  if (typeof x === "string") { const b = Buffer.from(x, "utf-8"); return Buffer.concat([head(3, b.length), b]); }
  if (Array.isArray(x)) return Buffer.concat([head(4, x.length), ...x.map(enc)]);
  if (x instanceof CMap) return Buffer.concat([head(5, x.entries.length), ...x.entries.flatMap(([k, v]) => [enc(k), enc(v)])]);
  if (x instanceof Tag) return Buffer.concat([head(6, x.tag), enc(x.value)]);
  throw new Error("cannot encode " + typeof x);
}

// Decoder that keeps the raw bytes of every item (needed to copy scripts and datums exactly).
// Refuses anything cut off, too long or nested too deep: the input may be a stranger's file.
function dec(buf, pos = 0, depth = 0) {
  const start = pos, ib = buf[pos++], major = ib >> 5, ai = ib & 31;
  const bad = () => { throw new Error("The file is damaged (bad CBOR)."); };
  if (ib === undefined || depth > 64) bad();
  if (ai >= 24 && ai <= 27 && pos + (1 << (ai - 24)) > buf.length) bad();
  const more = () => { if (pos >= buf.length) bad(); return buf[pos] !== 0xff; };
  const item = at => dec(buf, at, depth + 1);
  let n;
  if (ai < 24) n = BigInt(ai);
  else if (ai === 24) n = BigInt(buf[pos++]);
  else if (ai === 25) { n = BigInt(buf.readUInt16BE(pos)); pos += 2; }
  else if (ai === 26) { n = BigInt(buf.readUInt32BE(pos)); pos += 4; }
  else if (ai === 27) { n = buf.readBigUInt64BE(pos); pos += 8; }
  else if (ai === 31 && major >= 2 && major <= 5) n = null; // indefinite
  else bad();
  let value;
  if (major === 0) value = n;
  else if (major === 1) value = -1n - n;
  else if (major === 2 || major === 3) {
    if (n === null) { const parts = []; while (more()) { const r = item(pos); if (r.major !== major) bad(); parts.push(r.value); pos = r.end; } pos++; value = major === 2 ? Buffer.concat(parts) : parts.join(""); }
    else { if (n > BigInt(buf.length - pos)) bad(); const b = buf.subarray(pos, pos + Number(n)); pos += Number(n); value = major === 2 ? Buffer.from(b) : b.toString("utf-8"); }
  } else if (major === 4) {
    value = [];
    if (n === null) { while (more()) { const r = item(pos); value.push(r); pos = r.end; } pos++; }
    else for (let i = 0n; i < n; i++) { const r = item(pos); value.push(r); pos = r.end; }
  } else if (major === 5) {
    value = [];
    const step = () => { const k = item(pos); const v = item(k.end); value.push([k, v]); pos = v.end; };
    if (n === null) { while (more()) step(); pos++; } else for (let i = 0n; i < n; i++) step();
  } else if (major === 6) { const r = item(pos); value = { tag: Number(n), item: r }; pos = r.end; }
  else if (major === 7) value = ai;
  return { major, value, start, end: pos, raw: buf.subarray(start, pos) };
}
const mapGet = (m, key) => { const e = m.value.find(([k]) => k.major === 0 && k.value === BigInt(key)); return e ? e[1] : null; };
const untag = r => (r.major === 6 ? r.value.item : r);

// ── Bech32 (addresses) ──────────────────────────────────────────────────────────────────────────
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function bech32Bytes(s) {
  const data = [...s.slice(s.lastIndexOf("1") + 1)].map(c => CHARSET.indexOf(c)).slice(0, -6);
  const out = []; let acc = 0, bits = 0;
  for (const v of data) { acc = ((acc << 5) | v) & 0xffffff; bits += 5; while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); } }
  return Buffer.from(out);
}

// ── Pieces ──────────────────────────────────────────────────────────────────────────────────────
const SPEND_REDEEMER = new Tag(1280, []);  // Constr 7 [] — credential-manager hot NFT "Vote"
const VOTE_REDEEMER = new CMap([]);         // {} — as `--vote-redeemer-value {}`
const VOTE_CODE = { no: 0, yes: 1, abstain: 2 };
const input = (txHash, ix) => [Buffer.from(txHash, "hex"), ix];
const cmpBuf = (a, b) => Buffer.compare(a, b);

// A vote transaction works for three days. After that, one that was signed and set aside can't be used any more.
const LIFETIME = 3 * 86400;                  // slots; one slot is one second
const MAX_FEE = 2000000n;                    // 2 ada. A vote costs well under 1; more means the chain service gave wrong numbers
// The chain service says which slot it is now. On a public network that follows from the clock, so a wrong answer is noticed:
// otherwise it could make a vote that seems to work for three days work for a year.
const SLOT_ZERO = require("./offline").SLOT_ZERO[SETTINGS.network], SLACK = 900;
async function readTip() {
  const [tip] = await koios("/tip"), slot = Number(tip.abs_slot);
  if (!Number.isInteger(slot)) throw new Error("The chain service gave no time.");
  if (SLOT_ZERO !== undefined && Math.abs(SLOT_ZERO + slot - Date.now() / 1000) > SLACK) throw new Error("The chain service and this server's clock disagree about the time by more than 15 minutes, so nothing was built. Check the server's clock, or try again later.");
  return tip;
}
const lastSlot = (tip, scriptUpper = null) => Math.min(Number(tip.abs_slot) + LIFETIME, scriptUpper ?? Infinity);
const untilDate = (tip, slot) => new Date(Date.now() + (slot - Number(tip.abs_slot)) * 1000).toISOString();
function feeOk(fee, collateral = 0n) {
  if (BigInt(fee) > MAX_FEE || BigInt(collateral) > 2n * MAX_FEE) throw new Error("The fee came out far too high, so nothing was built. The chain service may be giving wrong numbers.");
}
function checkVotes(votes) {
  if (!votes.length) throw new Error("There are no votes to build.");
  if (new Set(votes.map(v => `${v.txId}#${v.index}`)).size !== votes.length) throw new Error("The same action is in this vote twice.");
  if (!votes.every(v => /^[0-9a-f]{64}$/.test(v.txId) && Number.isInteger(v.index) && Object.hasOwn(VOTE_CODE, v.vote) && /^[0-9a-f]{64}$/.test(v.hash) && typeof v.url === "string")) throw new Error("A vote is incomplete.");
}
// Does the built transaction hold exactly these votes: action, vote, address and fingerprint of each, by the right voter, and nothing else?
function sameVotes(body, votes, voterKind, hotHex) {
  const voters = mapGet(body, 19).value;
  if (voters.length !== 1) return false;
  const [voter, procs] = voters[0];
  if (Number(voter.value[0].value) !== voterKind || voter.value[1].value.toString("hex") !== hotHex) return false;
  const text = (txId, index, code, url, hash) => [txId, index, code, url, hash].join(" ");
  const built = procs.value.map(([id, p]) => text(id.value[0].value.toString("hex"), id.value[1].value, p.value[0].value, p.value[1].value[0].value, p.value[1].value[1].value.toString("hex")));
  return built.sort().join("\n") === votes.map(v => text(v.txId, v.index, VOTE_CODE[v.vote], v.url, v.hash)).sort().join("\n");
}

// Does this earlier transaction vote on one of these actions, but not in the same way?
function otherVote(txCborHex, votes) {
  const voters = mapGet(dec(Buffer.from(txCborHex, "hex")).value[0], 19).value;
  return voters.some(([, procs]) => procs.value.some(([id, p]) => {
    const v = votes.find(x => x.txId === id.value[0].value.toString("hex") && BigInt(x.index) === id.value[1].value);
    return v && (p.value[0].value !== BigInt(VOTE_CODE[v.vote]) || p.value[1].value[1].value.toString("hex") !== v.hash);
  }));
}

function value(lovelace, assets) {   // assets: { policyHex: { nameHex: qty } }
  const pols = Object.keys(assets || {}).sort();
  if (!pols.length) return BigInt(lovelace);
  return [BigInt(lovelace), new CMap(pols.map(p => [Buffer.from(p, "hex"),
    new CMap(Object.keys(assets[p]).sort().map(n => [Buffer.from(n, "hex"), BigInt(assets[p][n])]))]))];
}

// Plutus V3 language view for the script data hash: { 2: [cost model] }
function scriptDataHash(redeemersCbor, costModelV3) {
  const views = enc(new CMap([[2, costModelV3.map(BigInt)]]));
  return Buffer.from(blake2b256(Buffer.concat([redeemersCbor, views])), "hex");
}

/**
 * spec = {
 *   votes: [{ txId, index, vote: "yes"|"no"|"abstain", url, hash }],    (sorted here)
 *   hotHex,                       hot credential script hash
 *   hotUtxo: { txHash, index, address, lovelace, assets, datumCbor (Buffer) },
 *   feeUtxo: { txHash, index, lovelace },       ada-only administrator UTxO
 *   collateralUtxo: { txHash, index, lovelace }, ada-only administrator UTxO
 *   changeAddress,                administrator address (bech32)
 *   signers: [keyHashHex, ...],   required signers
 *   credentialScript, nftScript: Buffer (Plutus V3 flat bytes, as in the witness set)
 *   exUnits: { spend: [mem, steps], vote: [mem, steps] },
 *   fee, costModelV3: [..], collateralPercent, lastSlot
 * }
 */
function buildTx(spec) {
  const votes = [...spec.votes].sort((a, b) => cmpBuf(Buffer.from(a.txId, "hex"), Buffer.from(b.txId, "hex")) || a.index - b.index);
  const inputs = [input(spec.hotUtxo.txHash, spec.hotUtxo.index), input(spec.feeUtxo.txHash, spec.feeUtxo.index)]
    .sort((a, b) => cmpBuf(a[0], b[0]) || a[1] - b[1]);
  const hotIdx = inputs.findIndex(i => i[0].toString("hex") === spec.hotUtxo.txHash && i[1] === spec.hotUtxo.index);
  const fee = BigInt(spec.fee);
  const change = BigInt(spec.feeUtxo.lovelace) - fee;
  if (change < 1000000n) throw new Error("The fee UTxO is too small to pay the fee and leave change.");
  const totalCollateral = (fee * BigInt(spec.collateralPercent) + 99n) / 100n;
  const collReturn = BigInt(spec.collateralUtxo.lovelace) - totalCollateral;
  if (collReturn < 1000000n) throw new Error("The collateral UTxO is too small.");

  const hotOut = new CMap([
    [0, bech32Bytes(spec.hotUtxo.address)],
    [1, value(spec.hotUtxo.lovelace, spec.hotUtxo.assets)],
    [2, [1, new Tag(24, spec.hotUtxo.datumCbor)]]]);
  const changeOut = [bech32Bytes(spec.changeAddress), change];   // legacy array form, as the CLI writes it
  const collOut = [bech32Bytes(spec.changeAddress), collReturn];

  const procedures = new CMap(votes.map(v => [input(v.txId, v.index),
    [VOTE_CODE[v.vote], [v.url, Buffer.from(v.hash, "hex")]]]));
  const voting = new CMap([[[1, Buffer.from(spec.hotHex, "hex")], procedures]]);   // 1 = CC hot script

  const redeemers = new CMap([
    [[0, hotIdx], [SPEND_REDEEMER, spec.exUnits.spend.map(BigInt)]],
    [[4, 0], [VOTE_REDEEMER, spec.exUnits.vote.map(BigInt)]]]);
  const redeemersCbor = enc(redeemers);

  // Field order as the credential-manager / cardano-cli build writes it: 0,13,1,16,17,2,3,14,11,19
  const body = new CMap([
    [0, set(inputs)],
    [13, set([input(spec.collateralUtxo.txHash, spec.collateralUtxo.index)])],
    [1, [hotOut, changeOut]],
    [16, collOut],
    [17, totalCollateral],
    [2, fee],
    [3, BigInt(spec.lastSlot)],
    [14, set(spec.signers.map(h => Buffer.from(h, "hex")).sort(cmpBuf))],
    [11, scriptDataHash(redeemersCbor, spec.costModelV3)],
    [19, voting]]);
  const bodyCbor = enc(body);
  const txId = blake2b256(bodyCbor);
  // Unsigned: scripts (7) then redeemers (5); signatures (0) are put in front when the transaction is assembled.
  const witnesses = new CMap([
    [7, set([spec.credentialScript, spec.nftScript].sort((a, b) => cmpBuf(a, b)))],
    [5, new Raw(redeemersCbor)]]);
  const txCbor = enc([new Raw(bodyCbor), witnesses, true, null]);
  return { txId, bodyCbor, txCbor, fee, totalCollateral, change };
}

// Minimum fee for a transaction carrying `vkeys` signatures (each vkey witness is 101 bytes;
// the witness-set entry 0 adds a few bytes of headers).
function minFee(txCbor, vkeys, exUnits, p) {
  const size = txCbor.length + vkeys * 101 + 6;
  const mem = exUnits.spend[0] + exUnits.vote[0], steps = exUnits.spend[1] + exUnits.vote[1];
  return BigInt(p.min_fee_a * size + p.min_fee_b + Math.ceil(p.price_mem * mem + p.price_step * steps));
}

// ── Live build from Koios ──────────────────────────────────────────────────────────────────────
async function koios(path, body) {
  const r = await fetch(KOIOS + path, body === undefined ? { signal: AbortSignal.timeout(30000) } :
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`Koios ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// Ask the node (Ogmios via Koios) to run the scripts; returns { spend: [mem, steps], vote: [mem, steps] }.
async function evaluate(txCbor) {
  const r = await koios("/ogmios", { jsonrpc: "2.0", method: "evaluateTransaction", params: { transaction: { cbor: txCbor.toString("hex") } } });
  if (r.error) throw new Error("The node rejected the scripts: " + JSON.stringify(r.error).slice(0, 600));
  const out = {};
  for (const x of r.result) out[x.validator.purpose === "spend" ? "spend" : x.validator.purpose === "vote" ? "vote" : x.validator.purpose] = [x.budget.memory, x.budget.cpu];
  if (!out.spend || !out.vote) throw new Error("Unexpected evaluation result: " + JSON.stringify(r.result).slice(0, 300));
  return out;
}

// The two Plutus V3 scripts, copied from the transaction that last moved the hot NFT.
async function scriptsFrom(txHash, hotHex) {
  const [{ cbor }] = await koios("/tx_cbor", { _tx_hashes: [txHash] });
  const tx = dec(Buffer.from(cbor, "hex"));
  const list = untag(mapGet(tx.value[1], 7)).value.map(s => s.value);
  const hashOf = b => blake2b224(Buffer.concat([Buffer.from([3]), b]));
  const credentialScript = list.find(b => hashOf(b) === hotHex);
  const nftScript = list.find(b => hashOf(b) === bech32Bytes(HOT_NFT_ADDR).subarray(1).toString("hex"));
  if (!credentialScript || !nftScript) throw new Error("Could not find both scripts in transaction " + txHash);
  return { credentialScript, nftScript };
}

const subsets = (arr, k) => k === 0 ? [[]] : arr.flatMap((x, i) => subsets(arr.slice(i + 1), k - 1).map(s => [x, ...s]));

/**
 * Build the member's unsigned vote transaction for `votes` ([{txId,index,vote,url,hash}]), paid by `adminAddress`.
 * Returns one variant per possible set of signers (any majority of the voting group), each evaluated by the node.
 */
async function buildNftVoteTransaction({ votes, adminAddress, hotHex, signerSets }) {
  const checks = [];
  checkVotes(votes);
  const group = await votingGroup();
  const [hotTxHash, hotIx] = group.utxo.split("#");
  const [hotU] = (await koios("/address_utxos", { _addresses: [HOT_NFT_ADDR], _extended: true }))
    .filter(u => u.tx_hash === hotTxHash && u.tx_index === Number(hotIx));
  if (!hotU || !hotU.inline_datum) throw new Error("Hot NFT UTxO or its datum not found.");
  const assets = {};
  for (const a of hotU.asset_list || []) (assets[a.policy_id] = assets[a.policy_id] || {})[a.asset_name] = Number(a.quantity);
  if (!(hotU.asset_list || []).some(a => a.policy_id + a.asset_name === HOT_NFT_UNIT)) throw new Error("Hot NFT not in the UTxO.");
  const { credentialScript, nftScript } = await scriptsFrom(hotTxHash, hotHex);

  const adminUtxos = (await koios("/address_utxos", { _addresses: [adminAddress], _extended: true }))
    .filter(u => !(u.asset_list || []).length && !u.reference_script && !u.inline_datum && !u.datum_hash)
    .sort((a, b) => Number(b.value) - Number(a.value));
  if (!adminUtxos.length) throw new Error("The administrator address has no ada-only UTxO to pay the fee.");
  const payU = adminUtxos[0];
  if (Number(payU.value) < 5000000) throw new Error("The administrator's largest ada-only UTxO has less than 5 ada.");

  const tip = [await readTip()];
  const [p] = await koios(`/epoch_params?_epoch_no=${tip[0].epoch_no}`);
  const params = { min_fee_a: p.min_fee_a, min_fee_b: p.min_fee_b, price_mem: p.price_mem, price_step: p.price_step };
  const base = {
    votes, hotHex,
    hotUtxo: { txHash: hotU.tx_hash, index: hotU.tx_index, address: HOT_NFT_ADDR, lovelace: Number(hotU.value), assets,
               datumCbor: Buffer.from(hotU.inline_datum.bytes, "hex") },
    feeUtxo: { txHash: payU.tx_hash, index: payU.tx_index, lovelace: Number(payU.value) },
    collateralUtxo: { txHash: payU.tx_hash, index: payU.tx_index, lovelace: Number(payU.value) },
    changeAddress: adminAddress, credentialScript, nftScript,
    costModelV3: p.cost_models.PlutusV3, collateralPercent: p.collateral_percent, lastSlot: lastSlot(tip[0]) };

  const variants = [], sets = signerSets || subsets(group.keyHashes, group.threshold);
  if (sets.length > 20) throw new Error(`There are ${sets.length} possible sets of signers. Use "Cast the vote", where the signers say who they are first.`);
  for (const signers of sets) {
    if (!signers.every(k => group.keyHashes.includes(k))) throw new Error("A chosen signer is not in the voting group.");
    let spec = { ...base, signers, exUnits: { spend: [14000000, 10000000000 / 2].map(Math.floor), vote: [2000000, 1000000000] }, fee: 2000000 };
    let ex = await evaluate(buildTx(spec).txCbor);
    const pad = u => u.map(x => Math.ceil(x * 1.05));          // 5% margin: the fee changes the script context slightly
    spec = { ...spec, exUnits: { spend: pad(ex.spend), vote: pad(ex.vote) } };
    let built = buildTx(spec);
    spec = { ...spec, fee: Number(minFee(built.txCbor, signers.length + 1, spec.exUnits, params)) };  // + administrator
    built = buildTx(spec);
    const final = await evaluate(built.txCbor);                // the node must accept the final transaction's scripts
    const within = ["spend", "vote"].every(k => final[k][0] <= spec.exUnits[k][0] && final[k][1] <= spec.exUnits[k][1]);
    if (!within) throw new Error("Execution budget grew after setting the fee; try again.");
    if (BigInt(spec.fee) < minFee(built.txCbor, signers.length + 1, spec.exUnits, params)) throw new Error("Fee below minimum.");
    feeOk(spec.fee, built.totalCollateral);
    variants.push({ signers, txId: built.txId, fee: spec.fee, exUnits: spec.exUnits, txCbor: built.txCbor.toString("hex") });
  }

  // Checks on what was built (from the first variant, decoded back).
  const t = dec(Buffer.from(variants[0].txCbor, "hex")), body = t.value[0];
  const outs = mapGet(body, 1).value;
  const back = outs[0];
  checks.push(["Hot NFT returns to its script address", mapGet(back, 0).value.equals(bech32Bytes(HOT_NFT_ADDR))]);
  checks.push(["Hot NFT datum (voting group) unchanged", mapGet(back, 2).value[1].value.item.value.equals(Buffer.from(hotU.inline_datum.bytes, "hex"))]);
  checks.push(["Hot NFT value unchanged", (() => { const v = mapGet(back, 1).value; return BigInt(v[0].value) === BigInt(hotU.value); })()]);
  checks.push(["Votes as in the vote package", sameVotes(body, votes, 1, hotHex)]);
  checks.push(["Only the fee is spent; the change returns to the fee address", outs.length === 2 && outs[1].value[0].value.equals(bech32Bytes(adminAddress)) && BigInt(outs[1].value[1].value) === BigInt(payU.value) - BigInt(variants[0].fee)]);
  checks.push(["Scripts accepted by the node for every signer set", true]);
  return { variants, group, checks, payFrom: `${payU.tx_hash}#${payU.tx_index}`, epoch: tip[0].epoch_no, voterKind: 1, until: untilDate(tip[0], base.lastSlot) };
}

// ── Single-key and native-script members ────────────────────────────────────────────────────────
// No scripts to run and nothing to spend but the fee:
//   inputs      one ada-only UTxO of the fee payer
//   outputs     change back to the fee payer
//   validity    until three days from now, or earlier if the native script has a time lock
//   votes       one voter (0 = hot key hash, 1 = hot native script), one procedure per governance action
//   witnesses   the native script (key 1) for a script voter; signatures are added when assembling
// The body does not name the signers, so one transaction serves any set that satisfies the credential;
// only the fee depends on how many sign.
// earlier: vote transactions submitted before that may still reach the chain, [{ txCbor, inputs: ["txhash#ix"], until }].
// Spending them again makes the two transactions conflict, so at most one of them can ever be accepted.
// (A credential-manager vote needs no such list: every vote spends the hot NFT's UTxO, so two always conflict.)
async function buildSimpleVoteTransaction({ votes, adminAddress, hotHex, signerSets, earlier = [] }) {
  checkVotes(votes);
  const mustSpend = [...new Set(earlier.flatMap(x => x.inputs))];
  const type = SETTINGS.credential.type;
  const script = type === "native-script" ? SETTINGS.credential.script : null;
  const group = await votingGroup();                       // checks the credential against the chain
  const tip = await readTip();
  const [p] = await koios(`/epoch_params?_epoch_no=${tip.epoch_no}`);
  const locks = script ? ns.validity(script, Number(tip.abs_slot)) : { lower: null, upper: null };
  const lower = locks.lower, upper = lastSlot(tip, locks.upper);

  const adaOnly = (await koios("/address_utxos", { _addresses: [adminAddress], _extended: true }))
    .filter(u => !(u.asset_list || []).length && !u.reference_script && !u.inline_datum && !u.datum_hash)
    .sort((a, b) => Number(b.value) - Number(a.value));
  const ref = u => `${u.tx_hash}#${u.tx_index}`;
  let payUs = mustSpend.length ? adaOnly.filter(u => mustSpend.includes(ref(u))) : [];
  if (!payUs.length) payUs = adaOnly.slice(0, 1);
  // An earlier one whose payment is gone can't be blocked any more. That matters only if it says something else about the same action.
  for (const x of earlier) if (!x.inputs.some(i => payUs.some(u => ref(u) === i)) && otherVote(x.txCbor, votes))
    throw new Error(`A different vote on the same action was sent earlier, and it could still arrive and replace this one. The chain service says its payment was spent, but not by that vote. Wait until it can't arrive any more (${x.until || "three days after it was made"}), or check in an explorer what spent ${x.inputs[0]}.`);
  payUs.sort((a, b) => cmpBuf(Buffer.from(a.tx_hash, "hex"), Buffer.from(b.tx_hash, "hex")) || a.tx_index - b.tx_index);
  if (!payUs.length) throw new Error("The fee address has no ada-only UTxO to pay the fee.");
  const payU = { value: String(payUs.reduce((t, u) => t + BigInt(u.value), 0n)) };          // what the inputs hold together
  if (Number(payU.value) < 3000000) throw new Error("The fee address's largest ada-only UTxO has less than 3 ada.");

  const sorted = [...votes].sort((a, b) => cmpBuf(Buffer.from(a.txId, "hex"), Buffer.from(b.txId, "hex")) || a.index - b.index);
  const procedures = new CMap(sorted.map(v => [input(v.txId, v.index), [VOTE_CODE[v.vote], [v.url, Buffer.from(v.hash, "hex")]]]));
  const voting = new CMap([[[script ? 1 : 0, Buffer.from(hotHex, "hex")], procedures]]);
  const witnesses = script ? new CMap([[1, set([new Raw(ns.toCbor(script))])]]) : new CMap([]);
  const build = fee => {
    const change = BigInt(payU.value) - BigInt(fee);
    if (change < 1000000n) throw new Error("The fee UTxO is too small to pay the fee and leave change.");
    const body = new CMap([
      [0, set(payUs.map(u => input(u.tx_hash, u.tx_index)))],
      [1, [[bech32Bytes(adminAddress), change]]],
      [2, BigInt(fee)],
      [3, BigInt(upper)],
      ...(lower !== null ? [[8, BigInt(lower)]] : []),
      [19, voting]]);
    const bodyCbor = enc(body);
    return { txId: blake2b256(bodyCbor), txCbor: enc([new Raw(bodyCbor), witnesses, true, null]) };
  };
  const feeFor = (txCbor, vkeys) => BigInt(p.min_fee_a * (txCbor.length + vkeys * 101 + 6) + p.min_fee_b);

  const sets = signerSets || (script ? ns.minimalSigners(script, locks.lower, locks.upper).sets : [[hotHex]]);
  const variants = [];
  for (const signers of sets) {
    if (!signers.every(k => group.keyHashes.includes(k))) throw new Error("A chosen signer is not a key of the hot credential.");
    if (script ? !ns.satisfied(script, signers, locks.lower, locks.upper) : !(signers.length === 1 && signers[0] === hotHex))
      throw new Error(script ? "These signers do not satisfy the hot credential's script." : "Only the hot key can sign.");
    let fee = 0n, built = build(fee);
    for (let i = 0; i < 4; i++) {                       // the fee's own size can change the fee
      const need = feeFor(built.txCbor, signers.length + 1);
      if (fee >= need) break;
      fee = need; built = build(fee);
    }
    if (fee < feeFor(built.txCbor, signers.length + 1)) throw new Error("Fee below minimum.");
    feeOk(fee);
    variants.push({ signers, txId: built.txId, fee: Number(fee), txCbor: built.txCbor.toString("hex") });
  }

  // Checks on what was built, decoded back.
  const t = dec(Buffer.from(variants[0].txCbor, "hex")), body = t.value[0];
  const [voter] = mapGet(body, 19).value[0];
  const outs = mapGet(body, 1).value;
  const checks = [
    [`Voter is ${NAME}'s hot ${script ? "script" : "key"}`, Number(voter.value[0].value) === (script ? 1 : 0) && voter.value[1].value.toString("hex") === hotHex],
    ["Votes as in the vote package", sameVotes(body, votes, script ? 1 : 0, hotHex)],
    ["Only the fee is spent; the change returns to the fee address",
      outs.length === 1 && outs[0].value[0].value.equals(bech32Bytes(adminAddress)) && BigInt(outs[0].value[1].value) === BigInt(payU.value) - BigInt(variants[0].fee)],
    ...(script ? [["The signers satisfy the script" + (locks.lower !== null || locks.upper !== null ? " within the validity interval" : ""), true]] : []),
  ];
  return { variants, group, checks, payFrom: payUs.map(ref).join(", "), epoch: tip.epoch_no,
           voterKind: script ? 1 : 0, until: untilDate(tip, upper) };
}

async function buildVoteTransaction(args) {
  return SETTINGS.credential.type === "credential-manager" ? buildNftVoteTransaction(args) : buildSimpleVoteTransaction(args);
}

// ── Signatures ──────────────────────────────────────────────────────────────────────────────────
const crypto = require("crypto");
const ED25519_DER_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// A cardano-cli witness file (TextEnvelope "TxWitness ConwayEra"): cborHex = [0, [vkey, signature]].
function parseWitness(text) {
  if (text.length > 16000) throw new Error("the file is too large for a signature");
  let env;
  try { env = JSON.parse(text); } catch { throw new Error("not a JSON witness file"); }
  if (!env || typeof env.cborHex !== "string") throw new Error("no cborHex in the file");
  if (!/Witness/i.test(String(env.type || ""))) throw new Error(`file type is "${env.type}", expected a witness (TxWitness ConwayEra)`);
  if (!/^([0-9a-f]{2})+$/i.test(env.cborHex)) throw new Error("the file is damaged");
  let w = dec(Buffer.from(env.cborHex, "hex"));
  if (w.major === 4 && w.value.length === 2 && w.value[0].major === 0) {
    if (w.value[0].value !== 0n) throw new Error("not a key witness (bootstrap witnesses are not supported)");
    w = w.value[1];
  }
  if (w.major !== 4 || w.value.length !== 2 || w.value[0].major !== 2 || w.value[1].major !== 2) throw new Error("unexpected witness layout");
  const vkey = w.value[0].value, sig = w.value[1].value;
  if (!Buffer.isBuffer(vkey) || vkey.length !== 32 || !Buffer.isBuffer(sig) || sig.length !== 64) throw new Error("unexpected key or signature size");
  return { vkey, sig, keyHash: blake2b224(vkey) };
}

function verifySignature(vkey, sig, txIdHex) {
  const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_DER_PREFIX, vkey]), format: "der", type: "spki" });
  return crypto.verify(null, Buffer.from(txIdHex, "hex"), key, sig);
}

// The payment key hash of a Shelley base/enterprise address with a key payment part, else null.
function paymentKeyHash(address) {
  const b = bech32Bytes(address);
  return (b[0] >> 4) % 2 === 0 && (b[0] >> 4) <= 6 ? b.subarray(1, 29).toString("hex") : null;
}

// Put signatures into an unsigned transaction. The witness set is written as 0 (signatures), 7, 5,
// the order of the credential-manager transactions on-chain; scripts and redeemers are copied byte for byte.
function assemble(txCborHex, witnesses) {
  const tx = dec(Buffer.from(txCborHex, "hex"));
  const [body, wit, valid, aux] = tx.value;
  const keep = wit.value.filter(([k]) => k.value !== 0n).map(([k, v]) => [Number(k.value), new Raw(v.raw)]);
  const seen = new Set();
  const vkeys = witnesses.filter(w => !seen.has(w.keyHash) && seen.add(w.keyHash))
    .sort((a, b) => a.keyHash.localeCompare(b.keyHash))          // as cardano-cli orders them
    .map(w => [w.vkey, w.sig]);
  const witnessSet = new CMap([[0, set(vkeys)], ...keep]);
  return enc([new Raw(body.raw), witnessSet, new Raw(valid.raw), new Raw(aux.raw)]);
}

// Are all inputs and the collateral of a transaction still unspent? (If not, it must be rebuilt.)
async function inputsUnspent(txCborHex) {
  const body = dec(Buffer.from(txCborHex, "hex")).value[0];
  const refs = [0, 13].map(k => mapGet(body, k)).filter(Boolean).flatMap(x => untag(x).value)   // inputs, and collateral if any
    .map(i => `${i.value[0].value.toString("hex")}#${Number(i.value[1].value)}`);
  const rows = await koios("/utxo_info", { _utxo_refs: [...new Set(refs)] });
  const spent = [...new Set(refs)].filter(r => { const u = rows.find(x => `${x.tx_hash}#${x.tx_index}` === r); return !u || u.is_spent; });
  return { ok: spent.length === 0, spent };
}

// How many confirmations a transaction has, or null if it isn't on the chain. Throws if the chain service doesn't say:
// "no answer" must never pass for "not there".
async function confirmations(txId) {
  let rows; try { rows = await koios("/tx_status", { _tx_hashes: [txId] }); } catch { rows = null; }
  if (!Array.isArray(rows)) throw new Error("The chain service didn't answer, so Countersign can't tell whether the vote has arrived. Try again in a minute.");
  const n = (rows.find(r => r.tx_hash === txId) || {}).num_confirmations;
  return n === null || n === undefined ? null : Number(n);
}

// The inputs a transaction spends ("txhash#ix"), collateral included.
function txInputs(txCborHex) {
  const body = dec(Buffer.from(txCborHex, "hex")).value[0];
  return [0, 13].map(k => mapGet(body, k)).filter(Boolean).flatMap(x => untag(x).value)
    .map(i => `${i.value[0].value.toString("hex")}#${Number(i.value[1].value)}`);
}

// Submit a signed transaction through Koios. Returns what the service answered: normally the transaction's ID. That is a promise, not proof.
async function submitTx(txCbor) {
  const r = await fetch(KOIOS + "/submittx", { method: "POST", headers: { "Content-Type": "application/cbor" },
    body: txCbor, signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`The node refused the transaction: ${text.slice(0, 800)}`);
  return text.replace(/"/g, "").trim().toLowerCase();
}

module.exports = { sameVotes, checkVotes, inputsUnspent, submitTx, confirmations, txInputs, parseWitness, verifySignature, paymentKeyHash, assemble,
  buildTx, minFee, buildVoteTransaction, evaluate, enc, dec, mapGet, untag, bech32Bytes, Tag, Raw, CMap };
