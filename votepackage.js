// Vote package for the administrator: everything needed to build the member's vote transaction,
// each piece checked. Nothing here signs or submits anything.
"use strict";

const { blake2b, blake2b256, blake2b224 } = require("./blake2b");   // blake2b-256 (RFC 7693): CIP-100 anchors; -224: key and script hashes

// ── CIP-129 governance action ID → transaction ID and index
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function decodeGovAction(id) {
  const m = /^gov_action1([02-9ac-hj-np-z]+)$/.exec(String(id || "").trim());
  if (!m) throw new Error("not a gov_action1… ID");
  const data = [...m[1]].map(c => CHARSET.indexOf(c)).slice(0, -6);
  const bytes = []; let acc = 0, bits = 0;
  for (const v of data) {
    acc = ((acc << 5) | v) & 0xffffff; bits += 5;
    while (bits >= 8) { bits -= 8; bytes.push((acc >> bits) & 255); }
  }
  if (bytes.length < 33) throw new Error("governance action ID too short");
  const txId = Buffer.from(bytes.slice(0, 32)).toString("hex");
  const index = bytes.slice(32).reduce((n, b) => n * 256 + b, 0);
  return { txId, index };
}

// ── The member's committee credential, from settings.json. The cold credential is fixed; the hot one
// can be rotated, so it is looked up on-chain, with an optional known value as fallback.
// Credential-manager members vote by spending the hot NFT, whose inline datum lists the voting group;
// a majority of that group must sign.
const { settings: SETTINGS } = require("./settings");
const NAME = SETTINGS.name;
const ALREADY = `${NAME} has already voted`;
const COLD_HEX = SETTINGS.coldHex;
const HOT_FALLBACK = SETTINGS.credential.hotFallback;
const HOT_NFT_ADDR = SETTINGS.credential.hotNftAddress;
const HOT_NFT_UNIT = SETTINGS.credential.hotNftUnit;
const KOIOS = SETTINGS.koios;
const GATEWAYS = SETTINGS.localIpfs ? [SETTINGS.localIpfs + "/ipfs/"]
  : ["https://ipfs.filebase.io/ipfs/", "https://ipfs.io/ipfs/", "https://dweb.link/ipfs/"];

async function hotCredential() {
  try {
    const r = await fetch(`${KOIOS}/committee_info`, { signal: AbortSignal.timeout(20000) });
    const m = (await r.json())[0].members.find(x => x.cc_cold_hex === COLD_HEX);
    if (m && m.cc_hot_hex) return { hex: m.cc_hot_hex, script: !!m.cc_hot_has_script, status: m.status, checked: true };
  } catch {}
  if (!HOT_FALLBACK) throw new Error(`Could not read ${NAME}'s hot credential from the chain, and settings.json has no hotFallbackHex.`);
  return { ...HOT_FALLBACK, checked: false };
}

async function koiosPost(path, body) {
  const r = await fetch(KOIOS + path, { method: "POST", headers: { "Content-Type": "application/json" },
                                        body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Koios ${path}: HTTP ${r.status}`);
  return r.json();
}

// Who can sign for the member, by credential type:
//   single-key          the hot key itself; 1 signature
//   native-script       the keys in the script (settings.json), checked against the hot credential on-chain;
//                       as many signatures as the smallest set that satisfies the script now
//   credential-manager  the voting group in the hot NFT's datum; a majority
const CRED_TYPE = SETTINGS.credential.type;
async function votingGroup() {
  if (CRED_TYPE === "single-key") {
    const hot = await hotCredential();
    if (hot.script) throw new Error(`${NAME}'s hot credential on-chain is a script, but settings.json says single-key.`);
    return { type: CRED_TYPE, keyHashes: [hot.hex], threshold: 1 };
  }
  if (CRED_TYPE === "native-script") {
    const ns = require("./nativescript"), script = SETTINGS.credential.script;
    const hot = await hotCredential(), h = ns.hash(script);
    if (!hot.script || hot.hex !== h)
      throw new Error(`The native script in settings.json (hash ${h}) is not ${NAME}'s hot credential on-chain (${hot.script ? "script" : "key"} ${hot.hex}).`);
    const r = await fetch(`${KOIOS}/tip`, { signal: AbortSignal.timeout(20000) });
    const tip = Number((await r.json())[0].abs_slot);
    const { lower, upper } = ns.validity(script, tip);
    const min = ns.minimalSigners(script, lower, upper);
    if (!min.sets.length) throw new Error("No set of signers can satisfy the hot credential's script now (check its time locks).");
    return { type: CRED_TYPE, keyHashes: ns.keyHashes(script), threshold: min.size, script };
  }
  return nftVotingGroup();
}

// The hot NFT UTxO and the voting group in its datum, read from the chain.
async function nftVotingGroup() {
  const utxos = await koiosPost("/address_utxos", { _addresses: [HOT_NFT_ADDR], _extended: true });
  const u = utxos.find(x => (x.asset_list || []).some(a => a.policy_id + a.asset_name === HOT_NFT_UNIT));
  if (!u) throw new Error(`${NAME}'s hot NFT was not found at its script address.`);
  const members = ((u.inline_datum || {}).value || {}).list || [];
  const keyHashes = members.map(m => m.fields[0].bytes);
  return { type: "credential-manager", utxo: `${u.tx_hash}#${u.tx_index}`, keyHashes, threshold: Math.floor(keyHashes.length / 2) + 1 };
}

async function alreadyVoted(hotHex, script = true) {
  try {
    const r = await fetch(`${KOIOS}/committee_votes?_cc_hot_id=${encodeURIComponent(hotToBech32(hotHex, script))}`, { signal: AbortSignal.timeout(30000) });
    return new Set((await r.json()).map(v => v.proposal_id));
  } catch { return null; }
}

function hotToBech32(hex, script = true) {  // CIP-129 cc_hot credential: header 0x03 for a script, 0x02 for a key
  const data = [script ? 3 : 2, ...Buffer.from(hex, "hex")];
  const five = []; let acc = 0, bits = 0;
  for (const b of data) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; five.push((acc >> bits) & 31); } }
  if (bits) five.push((acc << (5 - bits)) & 31);
  const hrp = "cc_hot", G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const polymod = vals => { let c = 1; for (const v of vals) { const t = c >> 25; c = ((c & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((t >> i) & 1) c ^= G[i]; } return c; };
  const exp = [...[...hrp].map(c => c.charCodeAt(0) >> 5), 0, ...[...hrp].map(c => c.charCodeAt(0) & 31)];
  const mod = polymod([...exp, ...five, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = [0, 1, 2, 3, 4, 5].map(i => (mod >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...five, ...chk].map(v => CHARSET[v]).join("");
}

async function fetchBack(cid) {
  for (const g of GATEWAYS) {
    try {
      const r = await fetch(g + cid, { signal: AbortSignal.timeout(30000) });
      if (r.ok) return { gateway: g + cid, bytes: Buffer.from(await r.arrayBuffer()) };
    } catch {}
  }
  return null;
}

const VOTE_FLAG = { constitutional: "--yes", unconstitutional: "--no", abstain: "--abstain" };
const VOTE_WORD = { constitutional: "Yes (Constitutional)", unconstitutional: "No (Unconstitutional)", abstain: "Abstain" };

// fileBytes: the exact JSON-LD uploaded; cidUri: "ipfs://…"; members: number of people in the internal vote
async function buildPackage(fileBytes, cidUri, members) {
  const problems = [];
  const cid = String(cidUri || "").replace(/^ipfs:\/\//, "");
  const doc = JSON.parse(fileBytes.toString("utf-8"));
  const body = doc.body || {};
  const { txId, index } = decodeGovAction(body.govActionId);
  const hash = blake2b256(fileBytes);

  const iv = body.internalVote || {};
  const counts = { constitutional: +iv.constitutional || 0, unconstitutional: +iv.unconstitutional || 0, abstain: +iv.abstain || 0 };
  const total = counts.constitutional + counts.unconstitutional + counts.abstain + (+iv.didNotVote || 0) + (+iv.againstVote || 0);
  if (total !== members) problems.push(`Internal vote adds up to ${total}, not ${members} members.`);
  const top = Math.max(...Object.values(counts));
  const leaders = Object.keys(counts).filter(k => counts[k] === top);
  const vote = top > 0 && leaders.length === 1 ? leaders[0] : null;
  if (!vote) problems.push("No single majority in the internal vote: the administrator must decide the on-chain vote.");
  const concl = String(body.conclusion || "").toLowerCase();
  if (vote === "constitutional" && (concl.includes("unconstitutional") || !concl.includes("constitutional")))
    problems.push("Majority is Yes, but the conclusion does not read as constitutional.");
  if (vote === "unconstitutional" && !concl.includes("unconstitutional"))
    problems.push("Majority is No, but the conclusion does not say unconstitutional.");
  if (vote === "abstain" && !concl.includes("abstain"))
    problems.push("Majority is Abstain, but the conclusion does not say abstain.");

  const back = await fetchBack(cid);
  let ipfs;
  if (!back) { ipfs = { ok: false, note: "Could not fetch the file back from any IPFS gateway yet (it can take a few minutes to appear)." }; problems.push(ipfs.note); }
  else if (blake2b256(back.bytes) !== hash) { ipfs = { ok: false, note: `The file served by IPFS does not match: ${back.gateway}` }; problems.push(ipfs.note); }
  else ipfs = { ok: true, note: `Fetched back from ${back.gateway}; identical to the uploaded file.` };

  const hot = await hotCredential();
  if (!hot.checked) problems.push(`Could not check ${NAME}'s hot credential on-chain; using the stored value.`);
  if (hot.status && hot.status !== "authorized") problems.push(`${NAME}'s committee status on-chain is "${hot.status}".`);

  let group = null;
  try { group = await votingGroup(); } catch (e) { problems.push("Could not work out who signs: " + e.message); }
  const voted = await alreadyVoted(hot.hex, hot.script);
  const govId = String(body.govActionId || "").trim();
  if (voted && voted.has(govId)) problems.push(ALREADY + " on this action on-chain (a new vote would replace it).");

  const item = { txId, index, flag: vote ? VOTE_FLAG[vote] : null, url: `ipfs://${cid}`, hash };
  const command = voteCommands([item], group, hot);

  return { govActionId: body.govActionId, txId, index, vote: vote ? VOTE_WORD[vote] : null, counts, internalVote: iv,
           anchorUrl: `ipfs://${cid}`, anchorHash: hash, ipfs, hotCredential: hot, group, item, command,
           problems, ready: problems.length === 0 };
}

// The credential-manager procedure (credential-manager.readthedocs.io, "Voting"), for one or more votes.
// File paths follow the manual's layout (init-hot/, orchestrator.addr); adjust them to the administrator's.
function voteCommands(items, group, hot) {
  if (CRED_TYPE !== "credential-manager") return cliVoteCommands(items, group, hot);
  const L = [];
  L.push("# 1. Hot NFT UTxO (" + NAME + "'s is at " + HOT_NFT_ADDR + (group ? ", currently " + group.utxo : "") + ")");
  L.push("cardano-cli conway query utxo --address " + HOT_NFT_ADDR + " --output-json > hot-nft.utxo", "");
  L.push("# 2. Vote file, datum and redeemer (" + items.length + " vote" + (items.length > 1 ? "s" : "") + " in one transaction)");
  L.push("orchestrator-cli vote \\", "  --utxo-file hot-nft.utxo \\", "  --hot-credential-script-file init-hot/credential.plutus \\");
  for (const it of items) {
    L.push(`  --governance-action-tx-id ${it.txId} \\`, `  --governance-action-index ${it.index} \\`,
           `  ${it.flag || "--yes|--no|--abstain  # DECIDE: no single internal majority"} \\`,
           `  --metadata-url ${it.url} \\`, `  --metadata-hash ${it.hash} \\`);
  }
  L.push("  --out-dir vote", "");
  const keys = group ? group.keyHashes : [];
  L.push(`# 3. Transaction bundle: all ${keys.length || "?"} voting-group members listed, any ${group ? group.threshold : "majority"} can sign`);
  L.push("tx-bundle build \\",
    "  --tx-in \"$(get-orchestrator-ada-only | jq -r '.key')\" \\",
    "  --tx-in-collateral \"$(get-orchestrator-ada-only | jq -r '.key')\" \\",
    "  --tx-in $(jq -r 'keys[0]' hot-nft.utxo) \\",
    "  --tx-in-script-file init-hot/nft.plutus \\",
    "  --tx-in-inline-datum-present \\",
    "  --tx-in-redeemer-file vote/redeemer.json \\",
    "  --tx-out \"$(cat vote/value)\" \\",
    "  --tx-out-inline-datum-file vote/datum.json \\",
    "  --required-signer-group-name voting \\",
    `  --required-signer-group-threshold ${group ? group.threshold : "<majority>"} \\`,
    ...keys.map(k => `  --required-signer-hash ${k} \\`),
    "  --vote-file vote/vote \\",
    "  --vote-script-file init-hot/credential.plutus \\",
    "  --vote-redeemer-value {} \\",
    "  --change-address $(cat orchestrator.addr) \\",
    "  --out-file vote/body.txbundle", "");
  L.push("# 4. Send vote/body.txbundle to all members; the first " + (group ? group.threshold : "majority") + " to sign are enough. Each member runs:");
  L.push("cc-sign --tx-bundle-file body.txbundle --private-key-file <your>.private --out-file <name>.witbundle", "");
  L.push("# 5. Administrator signs for the fee input, assembles with the members' witness files, and submits");
  L.push("tx-bundle witness --all --tx-bundle-file vote/body.txbundle --signing-key-file orchestrator.skey --out-file vote/orchestrator.witbundle");
  L.push("tx-bundle assemble --tx-bundle-file vote/body.txbundle \\", "  --witness-bundle-file <member1>.witbundle \\",
         "  --witness-bundle-file <member2>.witbundle \\", "  --witness-bundle-file vote/orchestrator.witbundle \\", "  --out-file vote/tx.json");
  L.push("cardano-cli conway transaction submit --tx-file vote/tx.json");
  return L.join("\n");
}

// Single-key and native-script members: plain cardano-cli. The administrator pays the fee from their own address.
function cliVoteCommands(items, group, hot) {
  const script = CRED_TYPE === "native-script";
  const n = group ? group.threshold : null;
  const src = group && group.script ? JSON.stringify(group.script) : "";
  const L = [`# 1. Vote file${items.length > 1 ? "s" : ""} (${items.length} vote${items.length > 1 ? "s" : ""} in one transaction)`];
  items.forEach((it, i) => {
    L.push("cardano-cli conway governance vote create \\", `  ${it.flag || "--yes|--no|--abstain  # DECIDE: no single internal majority"} \\`,
      `  --governance-action-tx-id ${it.txId} \\`, `  --governance-action-index ${it.index} \\`,
      script ? `  --cc-hot-script-hash ${hot.hex} \\` : `  --cc-hot-verification-key-hash ${hot.hex} \\`,
      `  --anchor-url ${it.url} \\`, `  --anchor-data-hash ${it.hash} \\`, `  --out-file vote-${i + 1}.vote`, "");
  });
  if (script) L.push("# Save the hot credential's script (credential.script in settings.json) as hot-script.json", "");
  L.push(`# 2. Transaction (${n === null ? "?" : n} signature${n === 1 ? "" : "s"} for the vote, plus one for the fee)`);
  L.push("cardano-cli conway transaction build \\", "  --tx-in <an ada-only UTxO of yours> \\", "  --change-address <your address> \\");
  items.forEach((_, i) => { L.push(`  --vote-file vote-${i + 1}.vote \\`); if (script) L.push("  --vote-script-file hot-script.json \\"); });
  if (src.includes('"before"')) L.push("  --invalid-hereafter <a slot no later than the script's \"before\" lock> \\");
  if (src.includes('"after"')) L.push("  --invalid-before <the current slot> \\");
  L.push(`  --witness-override ${n === null ? "<signers + 1>" : n + 1} \\`, "  --out-file vote.txbody", "");
  L.push(`# 3. ${script ? `${n === null ? "Enough" : n} of the script's key holders sign` : "The hot key holder signs"}, offline:`);
  L.push("cardano-cli conway transaction witness --tx-body-file vote.txbody --signing-key-file <hot>.skey --out-file <name>.witness", "");
  L.push("# 4. Sign for the fee input, assemble and submit");
  L.push("cardano-cli conway transaction witness --tx-body-file vote.txbody --signing-key-file <your payment>.skey --out-file fee.witness");
  L.push("cardano-cli conway transaction assemble --tx-body-file vote.txbody \\", "  --witness-file <name>.witness \\", "  --witness-file fee.witness \\", "  --out-file vote.tx");
  L.push("cardano-cli conway transaction submit --tx-file vote.tx");
  return L.join("\n");
}

// Open actions and the member's votes, cached for 10 minutes (used to hide drafts already dealt with).
let stateCache = { at: 0, value: null };
async function chainState() {
  if (stateCache.value && Date.now() - stateCache.at < 10 * 60 * 1000) return stateCache.value;
  const hot = await hotCredential();
  const voted = await alreadyVoted(hot.hex, hot.script);
  const r = await fetch(`${KOIOS}/proposal_list?select=proposal_id&ratified_epoch=is.null&enacted_epoch=is.null&dropped_epoch=is.null&expired_epoch=is.null`, { signal: AbortSignal.timeout(30000) });
  const open = new Set((await r.json()).map(p => p.proposal_id));
  if (!voted) throw new Error(`Could not read ${NAME}'s votes`);
  stateCache = { at: Date.now(), value: { open, voted } };
  return stateCache.value;
}

// One package for every uploaded rationale whose action is still open and not yet voted on by the member.
// opts.allowVoted: also take actions the member has voted on (a deliberate vote change; the new vote replaces the old).
async function buildBatch(entries, members, opts = {}) {
  const pkgs = [], skipped = [];
  // Cheap filter first: only actions still open for voting and not yet voted on by the member.
  const hot = await hotCredential();
  const voted = await alreadyVoted(hot.hex, hot.script);
  let open = null;
  try {
    const r = await fetch(`${KOIOS}/proposal_list?select=proposal_id&ratified_epoch=is.null&enacted_epoch=is.null&dropped_epoch=is.null&expired_epoch=is.null`, { signal: AbortSignal.timeout(30000) });
    open = new Set((await r.json()).map(p => p.proposal_id));
  } catch {}
  if (!voted || !open) throw new Error(`Could not read open actions or ${NAME}'s votes from Koios; try again.`);
  entries = entries.filter(e => {
    let id = "";
    try { id = String(JSON.parse(e.bytes.toString("utf-8")).body.govActionId || "").trim(); } catch {}
    if (!open.has(id)) return false;
    if (voted.has(id) && !opts.allowVoted) { skipped.push({ slug: e.slug, reason: "already voted" }); return false; }
    return true;
  });
  for (const e of entries) {
    try {
      const p = await buildPackage(e.bytes, e.cid, members);
      if (p.problems.some(x => x.startsWith(ALREADY))) {
        if (!opts.allowVoted) { skipped.push({ slug: e.slug, reason: "already voted" }); continue; }
        p.problems = p.problems.filter(x => !x.startsWith(ALREADY));
        p.ready = p.problems.length === 0; p.replaces = true;
      }
      pkgs.push({ slug: e.slug, ...p });
    } catch (err) { skipped.push({ slug: e.slug, reason: err.message }); }
  }
  if (!pkgs.length) return { pkgs, skipped, command: null, problems: [], ready: false };
  const group = pkgs[0].group;
  const problems = pkgs.flatMap(p => p.problems.map(x => `${p.govActionId.slice(0, 22)}…: ${x}`));
  return { pkgs, skipped, group, command: voteCommands(pkgs.map(p => p.item), group, hot), problems, ready: problems.length === 0 };
}

module.exports = { blake2b224, blake2b256, HOT_NFT_ADDR, HOT_NFT_UNIT, KOIOS, votingGroup, hotCredential, decodeGovAction, buildPackage, buildBatch, hotToBech32, voteCommands, chainState };
