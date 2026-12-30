// The rationale itself: reading and writing the draft file, counting the internal vote, and the published CIP-136 document.
// Used by the workspace page and by the server, so what people read, vote on and publish is made in one place.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(); else root.Rationale = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const FIELDS = [["summary", "Summary"], ["statement", "Rationale Statement"], ["discussion", "Precedent Discussion"], ["counterarguments", "Counterargument Discussion"], ["conclusion", "Conclusion"]];
  const REF_TYPES = ["RelevantArticles", "GovernanceMetadata", "Other"];
  const VOTES = { yes: "constitutional", no: "unconstitutional", abstain: "abstain", against: "againstVote" };
  const COUNT_KEYS = ["constitutional", "unconstitutional", "abstain", "didNotVote", "againstVote"];
  const plain = s => s.toLowerCase().replace(/\s+/g, "");
  const HEADINGS = { internalvotes: "votes", references: "references" }; for (const [k, h] of FIELDS) HEADINGS[plain(h)] = k;
  const tidy = s => String(s || "").replace(/\r\n?/g, "\n").trim();

  /** Reads a draft. Only the tool's own section headings split the text; other "## " lines belong to the section they are in. */
  function parse(text) {
    text = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const d = { govActionId: "", authorName: "", refs: [] }, parts = {}; for (const [k] of FIELDS) d[k] = "";
    const fm = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
    if (fm) { for (const l of fm[1].split("\n")) { const m = l.match(/^(\w+):\s*(.*)$/); if (m && /^govactionid$/i.test(m[1])) d.govActionId = m[2].trim(); if (m && /^authorname$/i.test(m[1])) d.authorName = m[2].trim(); } text = text.slice(fm[0].length); }
    let at = null;
    for (const line of text.split("\n")) {
      const m = line.match(/^## (.*)$/), k = m && Object.hasOwn(HEADINGS, plain(m[1])) && HEADINGS[plain(m[1])];
      if (k) { if (parts[k]) throw new Error(`The heading "## ${m[1].trim()}" is there twice. If it is part of the text, use "### " for it.`); parts[k] = []; at = k; }
      else if (at) parts[at].push(line);
    }
    for (const [k] of FIELDS) d[k] = tidy((parts[k] || []).join("\n"));
    for (const l of parts.references || []) {
      if (!l.trim().startsWith("|") || /^\|\s*:?-+/.test(l.trim())) continue;
      const c = l.trim().replace(/^\|/, "").replace(/(^|[^\\])\|$/, "$1").split(/(?<!\\)\|/).map(x => x.trim().replace(/\\\|/g, "|"));
      if (c.length < 3 || c[1].toLowerCase() === "label" || !(c[1] || c[2])) continue;
      d.refs.push({ type: REF_TYPES.includes(c[0]) ? c[0] : "Other", label: c[1], url: c[2] });
    }
    return d;
  }
  const clean = d => { const o = { govActionId: tidy(d.govActionId), authorName: tidy(d.authorName) }; for (const [k] of FIELDS) o[k] = tidy(d[k]);
    o.refs = (d.refs || []).map(r => ({ type: r.type, label: tidy(r.label), url: tidy(r.url) })).filter(r => r.label || r.url); return o; };
  /** What the internal votes are about: the text, without the tally. Two drafts with the same value say the same. */
  const content = d => { const c = clean(d); return JSON.stringify([c.govActionId, c.authorName, ...FIELDS.map(([k]) => c[k]), ...c.refs.map(r => [r.type, r.label, r.url])]); };

  /** The draft file. Refuses text that would not come back the same when it is read again. */
  function write(d, counts, logo, org) {
    const c = clean(d), cell = s => s.replace(/\|/g, "\\|"), n = counts || {};
    const text = ["---", `govActionId: ${c.govActionId}`, `authorName: ${c.authorName}`, "---", "",
      ...FIELDS.flatMap(([k, h]) => [`## ${h}`, "", c[k], ""]),
      "## Internal Votes", "", `- Yes (Constitutional): ${n.constitutional || 0}`, `- No (Unconstitutional): ${n.unconstitutional || 0}`, `- Abstain: ${n.abstain || 0}`, `- Did Not Vote: ${n.didNotVote || 0}`, `- Against Vote: ${n.againstVote || 0}`, "",
      "## References", "", "| Type | Label | URI |", "|------|-------|-----|", ...(c.refs.length ? c.refs.map(r => `| ${r.type} | ${cell(r.label)} | ${cell(r.url)} |`) : ["| RelevantArticles |  |  |"]),
      ...(logo ? ["", `![${org || ""}](ipfs://${logo})`] : [])].join("\n");
    let back; try { back = content(parse(text)); } catch (e) { throw new Error(e.message); }
    if (back !== content(c)) throw new Error("Some of the text can't be saved as it is. Check the references for unusual characters, such as a backslash before |.");
    return text;
  }

  /** votes: { memberId: "yes" | "no" | "abstain" | "against" }, only those that count. */
  function count(votes, members) {
    const n = Object.fromEntries(COUNT_KEYS.map(k => [k, 0]));
    for (const m of members) { const v = Object.hasOwn(votes, m.id) && votes[m.id]; n[Object.hasOwn(VOTES, v) ? VOTES[v] : "didNotVote"]++; }
    return n;
  }
  /** The vote that a tally allows. More than half of all members must have voted (Yes, No, Abstain or Against). Abstentions then drop out of the count:
   *  more Yes than No is a Yes, more No than Yes is a No, and a tie (including no Yes or No at all) is an Abstain.
   *  Returns { vote: "constitutional" | "unconstitutional" | "abstain" | null, why }. */
  function decide(iv, members) {
    const bad = why => ({ vote: null, why }), need = Math.floor(members / 2) + 1;
    if (!iv || typeof iv !== "object" || Object.keys(iv).some(k => !COUNT_KEYS.includes(k)) || COUNT_KEYS.some(k => !Number.isInteger(iv[k]) || iv[k] < 0)) return bad("The internal vote isn't five whole numbers.");
    const total = COUNT_KEYS.reduce((t, k) => t + iv[k], 0);
    if (total !== members) return bad(`Internal vote adds up to ${total}, not ${members} members.`);
    if (members - iv.didNotVote < need) return bad(`No majority: ${need} of the ${members} members must vote before the vote can be decided.`);
    if (iv.constitutional > iv.unconstitutional) return { vote: "constitutional", why: null };
    if (iv.unconstitutional > iv.constitutional) return { vote: "unconstitutional", why: null };
    return { vote: "abstain", why: null };
  }
  /** Why the conclusion doesn't fit the vote, or null. */
  function mismatch(vote, conclusion) {
    const c = String(conclusion || "").toLowerCase();
    if (vote === "constitutional" && (c.includes("unconstitutional") || !c.includes("constitutional"))) return "Majority is Yes, but the conclusion does not read as constitutional.";
    if (vote === "unconstitutional" && !c.includes("unconstitutional")) return "Majority is No, but the conclusion does not say unconstitutional.";
    if (vote === "abstain" && !c.includes("abstain")) return "Majority is Abstain, but the conclusion does not say abstain.";
    return null;
  }
  /** Why a finished document can't become a vote, or null. */
  function notReady(doc, members) { const b = doc.body || {}, d = decide(b.internalVote, members); return d.why || mismatch(d.vote, b.conclusion); }

  const LINK = /^(https?|ipfs|ar):\/\/\S+$/i;
  /** What still stands in the way of publishing. */
  function problems(d) {
    const c = clean(d), out = [];
    if (!/^gov_action1[02-9ac-hj-np-z]{50,80}$/.test(c.govActionId)) out.push("The governance action ID is missing or not valid.");
    if (!c.authorName) out.push("The author name is missing.");
    if (!c.summary) out.push("The summary is empty.");
    if (!c.statement) out.push("The rationale statement is empty.");
    c.refs.forEach((r, i) => { const name = `Reference ${i + 1}${r.label ? ` (${r.label})` : ""}`; if (!r.label) out.push(`${name} has no label.`); if (!r.url) out.push(`${name} has no address.`); else if (!LINK.test(r.url)) out.push(`${name} needs an address that starts with https:// or ipfs://.`); });
    return out;
  }
  function build(d, counts, logo) {
    const c = clean(d);
    return {
      "@context": { "@language": "en-us", CIP100: "https://github.com/cardano-foundation/CIPs/blob/master/CIP-0100/README.md#", CIP136: "https://github.com/cardano-foundation/CIPs/blob/master/CIP-0136/README.md#", hashAlgorithm: "CIP100:hashAlgorithm", body: { "@id": "CIP136:body", "@context": { references: { "@id": "CIP100:references", "@container": "@set", "@context": { GovernanceMetadata: "CIP100:GovernanceMetadataReference", Other: "CIP100:OtherReference", label: "CIP100:reference-label", uri: "CIP100:reference-uri", RelevantArticles: "CIP136:RelevantArticles" } }, summary: "CIP136:summary", rationaleStatement: "CIP136:rationaleStatement", precedentDiscussion: "CIP136:precedentDiscussion", counterargumentDiscussion: "CIP136:counterargumentDiscussion", conclusion: "CIP136:conclusion", internalVote: { "@id": "CIP136:internalVote", "@container": "@set", "@context": { constitutional: "CIP136:constitutional", unconstitutional: "CIP136:unconstitutional", abstain: "CIP136:abstain", didNotVote: "CIP136:didNotVote", againstVote: "CIP136:againstVote" } } } }, authors: { "@id": "CIP100:authors", "@container": "@set", "@context": { did: "@id", name: "http://xmlns.com/foaf/0.1/name", witness: { "@id": "CIP100:witness", "@context": { witnessAlgorithm: "CIP100:witnessAlgorithm", publicKey: "CIP100:publicKey", signature: "CIP100:signature" } } } } },
      hashAlgorithm: "blake2b-256",
      body: { govActionId: c.govActionId, summary: c.summary, rationaleStatement: c.statement, precedentDiscussion: c.discussion, counterargumentDiscussion: c.counterarguments, conclusion: c.conclusion, internalVote: counts, references: c.refs.map(r => ({ "@type": r.type, label: r.label, uri: r.url })) },
      authors: [Object.assign({ name: c.authorName }, logo ? { imageUrl: `ipfs://${logo}` } : {})],
    };
  }
  return { FIELDS, REF_TYPES, COUNT_KEYS, LINK, parse, content, write, count, decide, mismatch, notReady, problems, build };
});
