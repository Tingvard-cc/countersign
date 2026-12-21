# Countersign

*Reasoned. Agreed. Signed.*

> Setting up with an AI assistant? Point it to [AGENTS.md](AGENTS.md): a step-by-step guide written for assistants, so they can do the setup and ask you only what they need.

Countersign is a web tool for a member of Cardano's Constitutional Committee (CC). It takes a vote from first draft to the chain:

1. **Write.** Draft the rationale field by field, with a live preview and comments.
2. **Agree.** Everyone in the member's team records an internal vote.
3. **Publish.** The tool builds the CIP-136 rationale document, uploads it to IPFS and checks that it can be read back.
4. **Sign.** The tool builds the vote transaction. The people who hold the signing keys sign it **offline** and upload only their signatures.
5. **Submit.** Once enough signatures are in, anyone on the team submits the vote. The tool pays the fee from its own small wallet.

Countersign works for all three ways a CC member can hold its hot credential:

| Hot credential | Who signs |
|---|---|
| **One key** | The key holder. |
| **Native script** (for example "2 of 3 keys", optionally with time limits) | Any set of keys that satisfies the script. |
| **Intersect's credential manager** (hot NFT, Plutus) | A majority of the voting group in the NFT's datum. |

Other Plutus scripts are not supported yet.

> **Beta.** Countersign has been used for real mainnet votes in its credential-manager form. Its single-key and native-script paths have so far been tested only on a local test network. Before your first real vote, see [Before your first real vote](#before-your-first-real-vote).

## How keys stay safe

- **No signing key ever enters Countersign.** Signers download `body.json`, sign it on their own offline machine and upload the `.witness` file. The tool checks that each signature is valid for the current transaction and comes from an expected key.
- **The tool can't vote on its own.** Its fee wallet only pays fees; a vote still needs the signatures your hot credential requires.
- **Secrets are set in the server's environment:** IPFS keys, the fee wallet key and the Discord webhook. They are never shown on a page or written to `settings.json`. (If you don't set `FEE_SKEY`, the tool creates the fee wallet's key in its data folder instead.)
- **Passwords are stored hashed** (scrypt) and need at least 10 characters. Only the starting password is kept as written, in `settings.json`; everyone changes it at their first login.
- **Password guessing is slowed down:** after 5 wrong passwords for one name within 15 minutes, that name is locked for the rest of the 15 minutes (an administrator's password reset lifts it), and every failed attempt waits a second.
- Nothing is published or submitted without a person clicking for it.

### Why this is safe

A CC member has two kinds of keys. The **cold credential** is the member's identity: it authorizes the hot credential and can replace it. The **hot credential** is what votes, and its keys sign each vote.

"Cold" can be confusing here. The keys you sign votes with are **hot** keys, even when you keep them on an offline machine (a "cold environment") and think of them as cold. For a credential-manager member, the voting keys are the hot NFT's voting group; the cold credential is the cold NFT and its keys, which are used only to authorize or replace the hot NFT.

Countersign holds **neither**. It never sees the cold keys: voting doesn't use them, so they can stay fully offline, as they should. It never sees the hot keys either: it only receives signatures that their holders make offline, on a transaction they can inspect first.

So even if the server, the website or someone's password were compromised, an attacker would get no keys at all:
- **They could not take over your seat.** Changing the hot credential needs the cold keys, which never come near the tool.
- **They could not vote without your signers.** A vote needs signatures from your hot keys, and those never leave their holders' machines.
- **But they could try to trick your signers.** Whoever controls the server controls what the page shows and what `body.json` contains. They could show you one vote and hand you a `body.json` for another: a flipped vote, or a different rationale. **So every signer checks `body.json` on the offline machine before signing** (see [Check before you sign](#check-before-you-sign)). That check is what makes the whole setup safe; never skip it because the page looks right.
- **They could also disturb your work:** read or change drafts and internal votes, spend the small fee wallet, post fake messages to your Discord channel, and use your IPFS keys (for example to remove a published file, so keep two IPFS providers). Keep the fee wallet small, and don't reuse a Countersign password anywhere else.

And if a hot key were ever lost or exposed, the cold credential can authorize a new hot credential. That is why the cold keys must stay cold: they are the way back.

## What you need

- **Node.js 18 or newer.** There are no npm dependencies.
- **Somewhere to run it** that the whole team can reach: a small server, or a hosting service with a persistent disk (a `render.yaml` for [Render](https://render.com) is included). For trying it out, your own computer is enough.
- **An IPFS pinning account:** [Filebase](https://filebase.com) (its free plan is enough) and/or [Pinata](https://pinata.cloud). Configure both to keep two copies.
- **A little ada for fees:** about 5 ada to start. Most votes cost 0.2–1 ada.
- **Your cold credential ID**, as `cc_cold1…` or 56 hex characters.
- For signers: the usual offline signing setup for your keys (see [Signing](#signing)).

## Install

```bash
git clone <this repository> countersign
cd countersign
```

Set the secrets in the environment the server runs in, not in any file in the repository:

| Variable | Needed | What it is |
|---|---|---|
| `FILEBASE_KEY`, `FILEBASE_SECRET`, `FILEBASE_BUCKET` | One IPFS provider is required | Filebase access key, secret and the name of an **IPFS** bucket. |
| `PINATA_JWT` | (or this, or both) | Pinata API key (JWT) with `org:files:write`. |
| `FEE_SKEY` | Recommended | The fee wallet: the `cborHex` of a cardano-cli payment `.skey`. If it is not set, the tool creates a wallet and keeps it in the data folder. |
| `DATA_DIR` | On a host | Where drafts, the archive and settings are kept. Must be a persistent disk. Default `./data`. |
| `PORT` | Optional | Default 3456. |
| `DISCORD_WEBHOOK` | Optional | A Discord channel webhook. The tool posts each step of a vote there. |
| `PUBLIC_URL` | Optional | The tool's address, used in Discord messages. On Render it is not needed: the tool uses Render's `RENDER_EXTERNAL_URL`. |
| `SIGNERS` | Optional | Who holds which signing key, as `id=<key hash>,id=<key hash>`. Usually not needed: the setup page stores each person's key in `settings.json`. |
| `SIGNATURE_CID` | Optional | IPFS CID of an image (for example your logo) shown with the member's name in published rationales. |
| `FILEBASE_ENDPOINT`, `PINATA_UPLOAD_URL` | Optional | Other upload addresses for the two IPFS providers. The defaults are right for normal use. |
| `SETUP_TOKEN` | Optional | Fixes the first-run setup link's token instead of a random one. |
| `SETTINGS_FILE` | Optional | Path of `settings.json`. Default `<DATA_DIR>/settings.json`. |

Then start it:

```bash
npm start
```

On Render: create a Blueprint from this repository (it reads `render.yaml`), then enter the secrets in the service's **Environment** page.

## First run: the setup page

With no `settings.json`, the server shows only a setup page. Its link, with a one-time token, is printed in the server log:

```
🛠   No settings yet: setup page on http://localhost:3456/setup?token=…
```

The token stops anyone else who finds a freshly deployed server from configuring it. On the page:

1. **Choose the network** (mainnet or preprod) and enter your **cold credential**. Click **Look up on chain**. The tool reads your hot credential and works out its type, signing keys and how many signatures a vote needs.
   - A native script that has never voted is not visible on chain yet: paste its JSON (the file you gave `cardano-cli`). The tool checks it against your hot credential's hash.
   - A credential-manager member that has never voted: give the hot NFT's address and asset unit.
2. **Name** the member as it should appear in rationales.
3. **People.** Add everyone who will use the tool. Link each signing key to the person who holds it, and mark at least one administrator.
   - The names are shown in the tool and in Discord messages, next to the key each person signs with. They are kept in `settings.json` on the server. If you don't want to reveal who holds which key, use code names that only your team knows (for example "Signer North" or "Oak") rather than real names.
4. **Starting password.** Everyone logs in with it the first time and can then change their own.
5. The page shows which secrets the server has. **Save** checks everything against the chain again, writes `settings.json` and starts the tool.

To change settings later, edit `settings.json` and restart, or delete it to run the setup again. `settings.example.json` shows the format for a credential-manager member, and `examples/` has one for a single-key and a native-script member.

## Using it

**Writing.** Pick an open governance action from the list, write the rationale and record the internal votes. The tool checks that the vote and the conclusion agree, so a majority "No" needs a conclusion that says "unconstitutional".

**Publishing.** **Save JSON**, then **Upload All**: each pending rationale goes to IPFS and into the archive. Uploading opens a vote for every rationale whose action is still open.

**Signing.** In the vote panel, signers click **I'll sign** until there are enough. The tool then builds the transaction and offers `body.json`. Each of them checks it and signs it offline, then uploads the `.witness`. When all signatures are in, anyone clicks **Submit**.

**Changing a vote.** An administrator can open a new vote for an action the member has already voted on, from the archive. Submitting replaces the earlier vote and rationale on-chain.

**Discord (optional).** With `DISCORD_WEBHOOK` set, the tool posts when a vote opens, who will sign, `body.json` itself, each signature and the submitted transaction.

### Check before you sign

On the offline machine, decode `body.json` before signing it:

```bash
cardano-cli debug transaction view --tx-file body.json
# older cardano-cli versions: cardano-cli conway transaction view --tx-file body.json
```

Check its voting procedures against what your team agreed:
- the **voter** is your hot credential;
- each **governance action ID** is the action you mean;
- each **vote** (Yes, No or Abstain) is the one agreed;
- each **anchor** is the rationale you reviewed: its URL is the `ipfs://` address of that file, and its hash is the blake2b-256 hash of that file, which you compute yourself (for example `b2sum -l 256 rationale.jsonld`).

Sign only if all of it matches. Don't rely on what the page or Discord says.

### Signing

Signers sign `body.json` with the tools they already use for their keys. For an ordinary cardano-cli key:

```bash
cardano-cli conway transaction witness --tx-body-file body.json \
  --signing-key-file hot.skey --out-file my.witness
```

For credential-manager voting keys kept in Intersect's encrypted format:

```bash
cc-sign --tx-body-file body.json --private-key-file my.private --out-file my.witness
```

In each case, only the `.witness` file goes back to the tool, which accepts it only from a key that said it will sign.

If someone steps back after `body.json` was built, that `body.json` is void. The tool builds a new one when enough people have said they will sign (for a native script, at once if the remaining signers are still enough).

### The fee wallet

The tool's address and balance are shown in the vote panel. Top it up with at least 5 ada in **one** payment: the tool pays each fee (and, for the credential manager, the collateral) from a single ada-only output, which must hold at least 5 ada for the credential manager and 3 ada otherwise. You get a warning, in the panel and on Discord, when the total balance falls below 5 ada. The warning looks at the total, so a wallet holding only small amounts can still be too fragmented to pay: top it up in one payment.

## Before your first real vote

- **Try it on preprod** if your organisation has a test committee seat there. Otherwise, make your first mainnet vote a supervised one, with everyone doing the [check before signing](#check-before-you-sign) together.
- **If Submit reports an error or times out, just click Submit again.** Countersign first checks whether the vote already reached the chain, and records it as cast if so. It also notices a vote that arrives later. A vote can't be cast twice: retrying sends the same transaction, and if `body.json` is rebuilt, the new transaction spends the same input as the one that may still be on its way, so the ledger accepts only one of them.
- Native scripts with time limits: the transaction is only valid until the script's next "before" slot. Sign and submit within that window.

## Testing without a real seat

`devnet/` runs a local test network on the Sandbox, a Python emulator of the Conway ledger, with test members of each credential type. No real ada or keys are involved. See [devnet/README.md](devnet/README.md).

## Files

| File | What it does |
|---|---|
| `server.js` | The web server: drafts, archive, IPFS upload, and the voting round. |
| `countersign.html` | The page the team works in. |
| `setup.js`, `setup.html` | The first-run setup. |
| `settings.js` | Reads and checks `settings.json`. |
| `votepackage.js` | Reads the chain via Koios: the hot credential, who signs, open actions, existing votes. |
| `votetx.js` | Builds, checks, assembles and submits the vote transaction. |
| `nativescript.js` | Native scripts: hashing, who can satisfy them, time limits. |
| `feewallet.js` | The fee wallet. |
| `PLAN.md` | What's done and what's next. |

## Licence

MIT. See [LICENSE](LICENSE).
