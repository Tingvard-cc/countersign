# Countersign: a generic version for any CC member

*Reasoned. Agreed. Signed.*

A web tool for a Constitutional Committee member to draft its CIP-136 vote rationales, agree on them internally, publish them on IPFS and sign and submit the on-chain vote. It is based on the tool Tingvard uses (`Thomas-nada/rationale-generator`), with everything Tingvard-specific moved into a configuration file.

Status (21 December 2026): phases 1–3 done; private beta in preparation. MIT licence. See README.md for installing and using it.

## What stays the same

The workflow is already generic:

1. **Write.** The member writes, or receives, a draft in Markdown, with a live preview.
2. **Internal votes.** Each person in the member organisation votes.
3. **JSON.** The tool builds the CIP-136 JSON-LD document.
4. **Upload.** The tool uploads the document to IPFS and archives it.
5. **Sign and submit.** The tool opens a signing round. The required signers sign offline and upload witnesses. The tool submits the vote.

The following carry over almost unchanged:
- the archive and the vote-change option;
- the Discord notices (optional);
- the fee wallet, which pays the fee so signers never need a funded wallet;
- the IPFS fetch-back and hash checks;
- the check that the vote matches the conclusion.

## What becomes configuration

Everything Tingvard-specific moves to one `config.json`. A setup page in the tool edits it, and the file can also be edited by hand.

| Area | Today (Tingvard) | Generic |
|---|---|---|
| Identity | "Tingvard", logo, default password | Name, logo or signature image, author name in the JSON-LD |
| People | Three people, fixed in the code | Any number of people, with roles: admin, voter, signer |
| Internal vote | 3 members, majority | Count and threshold set in config; `didNotVote` and `againstVote` reported as CIP-136 requires |
| Rationale format | Tingvard's house format and checks | No checks by default. Optional templates and checks, with Tingvard's format offered as one example template |
| Hot credential | Credential-manager hot NFT at fixed addresses | One of three credential types (next section) |
| IPFS | Filebase or Pinata | Filebase, Pinata, Blockfrost or another S3-compatible pinning service, or the member's own IPFS node (Kubo API) |
| Chain data | Koios mainnet | Koios mainnet or preprod (preview later). Blockfrost as an alternative |
| Notifications | Discord webhook | Discord or Slack webhook, or none |

## The three kinds of hot credential

The tool asks only the hot credential to vote. The cold credential is never involved, and **no key ever goes into the tool**: signing always happens offline, and only witnesses come back.

1. **Single key.** The hot credential is one key hash.
   - The vote transaction needs one witness, from that key.
   - Flow: one signer downloads body.json, signs it offline (cardano-cli or a hardware wallet) and uploads the witness.
2. **Native script.** The hot credential is a native script, for example "2 of 3 keys" or "all of".
   - The tool reads the script from config, checks its hash against the credential on-chain, and works out how many signatures it needs.
   - It puts the script in the transaction's witness set.
   - The signing round asks for as many signers as the script needs, from the keys the script lists.
   - Time-lock conditions in the script (`before`/`after`) set the transaction's validity interval.
3. **Plutus script.** The hot credential is a Plutus script.
   - **Intersect's credential-manager** (hot NFT): supported fully, as Tingvard is today. Config gives the hot NFT's policy and name and the script address.
     - The tool reads the voting group from the NFT's datum and copies the scripts from chain.
     - It builds the spend-and-return transaction with the right redeemer, collateral and required signers.
     - The signing round asks for the group's threshold.
   - **Any other Plutus script:** a redeemer can't be built without knowing the script's logic. For these, the tool stops after step 4 and hands over everything a member's own tooling needs:
     - the anchor URL and hash;
     - a vote file per action;
     - the exact `cardano-cli conway governance vote create` commands.

     Further script families can be added later as plug-ins, each one a module that builds the transaction and says who must sign.

On setup, the tool reads the member's **cold credential** (the CC member ID) from config and looks up the authorised hot credential on-chain. It then tells the operator which of the three kinds it is, and refuses to start a signing round if the configured credential doesn't match the chain.

## Design choices

- **Same tech as today.** Node, with no framework, one server file and static HTML pages. It runs on Render's free plan or any small VPS. There is no build step.
- **Transaction building stays in JavaScript.** It extends the current CBOR builder with key-hash and native-script voters.
  - Every transaction is checked against the chain before signing (evaluated through Koios or Blockfrost).
  - The signer list is checked against the credential.
- **Testing on a test network first.** Each of the three credential types gets a real end-to-end vote on a test network before the tool claims to support it. The test network is a local devnet built on the Sandbox ledger (`devnet/`, no Docker) where we control the committee, and preprod where possible.
- **Data stays with the member.** Drafts, votes and the archive live on the member's own server. Nothing is sent to anyone else.

## Phases

1. **Extract.** Done (21 Dec 2026). Every Tingvard constant is in `settings.json`; with Tingvard's settings the tool behaves as before.
2. **Single-key and native-script voting.** Done (21 Dec 2026). One transaction serves any set of signers that satisfies the credential (the body doesn't name them).
   Each type cast a full vote through the app on the devnet (`devnet/`); one signature on a 2-of-3 script was refused by the ledger.
   Not yet tested: a native script with time locks (`before`/`after`), on the ledger; a real preprod credential.
3. **Setup page.** Done (21 Dec 2026). With no settings.json the server runs only `/setup` (guarded by a token printed in the log).
   From the network and the cold credential it reads the hot credential and its type from the chain: a key; a native script
   (from `script_info`, or pasted and checked against the hash); a credential-manager hot NFT (found in the member's last vote,
   or given). People are pre-filled per signing key. Saving checks the chain again, writes settings.json and starts the tool.
   Secrets stay in the environment; the page only shows whether they are set. Changing settings later: edit the file or delete it.
4. **Other Plutus scripts.** The export path: anchor, vote files and CLI commands.
5. **Templates.** Rationale templates per action type, optional format checks, and Tingvard's house format as an example.
6. **Docs and a demo.** Setup guide, a "how voting works" page for members, and the demo artifact adapted to the generic tool.

## Open decisions (for the owner)

- **Open source or private?** If it is for any CC member, a public repo with a licence (MIT or Apache-2.0) is the natural home. Until decided, this folder stays local with no remote.
- **Name.** Decided 21 Dec 2026: **Countersign**, tagline "Reasoned. Agreed. Signed."
- **Hosting help.** Each member hosts their own copy (the default), or a hosted service. A hosted service would hold other members' drafts and isn't recommended.
- **Test credentials.**
  - On preprod, a new CC member needs an Update Committee action that DReps and SPOs ratify, so we can't rely on getting one.
  - A local devnet (Yaci DevKit) lets us create committee members of all three kinds ourselves. That needs Docker on this PC.
  - The fallback is testing against the transaction formats alone, with no real chain.
