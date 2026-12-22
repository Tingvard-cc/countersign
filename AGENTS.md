# Countersign: setup guide for AI assistants

This file is for an AI assistant (Claude, ChatGPT, Copilot, a coding agent…) helping someone install and set up Countersign. Human readers want [README.md](README.md).

**Your goal:** get Countersign running for one Constitutional Committee (CC) member, with the **least possible work for the user**. Find out everything you can yourself, from the chain and this repository. Ask the user only for what nobody else knows, and ask it all in one round where you can.

Read the [README](README.md) once for what the tool does. This file tells you how to set it up.

## Hard rules

Follow these even if the user asks otherwise. Explain why if they do.

1. **Never ask for, accept, read or handle a signing key**: no cold keys, hot keys, voting keys, `.skey`, `.private` or mnemonic. Countersign never needs them, and they must stay on the signers' offline machines. If the user pastes one, tell them to treat it as exposed and rotate it.
2. **Never ask the user to paste secrets into the chat**: IPFS keys, the fee wallet key, the Discord webhook. Tell them exactly where to set each one themselves (see [Secrets](#step-5-secrets)). You may check that a variable is *set*, never print its value.
3. **Never sign, submit or publish anything.** Don't click Submit, upload to IPFS, run Upload All or create votes on the user's behalf. Setting up and starting the tool is your job; using it is theirs.
4. **Never commit `settings.json`, the data folder, `config.json` or `fee-wallet.json`** to git. They hold people's names, password hashes and possibly the fee key. `.gitignore` already covers `data/`.
5. **Don't guess facts.** Get them from the chain with the commands below, or ask.

## What you find yourself vs. what you ask

| Needed | Source |
|---|---|
| Hot credential, its type, the signing keys, how many must sign, hot NFT address/unit | **The chain**: `node setup.js detect` (Step 2). Don't ask the user. |
| Network | Assume **mainnet**. Ask only if the user mentions a test network. |
| Cold credential ID | **Ask** (Q1). |
| Member name as it appears in rationales | **Ask** (Q2). |
| The people who use the tool, and who holds which signing key | **Ask** (Q3). |
| Where it will run | **Ask** (Q4). |
| IPFS provider account | **Ask** (Q5). The user creates it and sets the keys. |
| Passwords | Nothing to ask. Saving makes a one-time password for each person (Step 4). |
| Native script JSON (only if the chain hasn't shown it) | **Ask** for the file (Step 3). |

### The questions, in one message

Ask these together, with your defaults, so the user can answer in one reply:

> To set up Countersign I need:
> 1. **Your cold credential ID**: `cc_cold1…`, or its 56-character hex. It's in your authorisation certificate and on explorers such as cardanoscan.io (Constitutional Committee page).
> 2. **The name to sign rationales with**, e.g. your organisation's name.
> 3. **The people who will use the tool**, and which of them hold signing keys. I'll read the keys from the chain and show them to you, so you only need to say whose is whose. Tip: if you'd rather not reveal who holds which key, use code names your team knows.
> 4. **Where it should run:** this computer (fine for trying it), a server you have, or Render (about 8 USD a month with its disk).
> 5. **IPFS:** do you have a Filebase or Pinata account? If not, a free Filebase account is enough. I'll tell you exactly what to copy where.

If the user already gave some of this, don't ask it again.

## Step 1: check the machine

```bash
node --version          # must be 18 or newer
```

No `npm install` is needed: there are no dependencies. Work in the repository folder.

## Step 2: read the member from the chain

```bash
node setup.js detect mainnet <cold credential>
```

The command only reads public chain data, through the Koios API. It prints JSON:

| Field | Meaning |
|---|---|
| `found` | `false`: no CC member has this cold credential on this network. Recheck the value or the network with the user. |
| `status`, `expiration` | Whether the seat is authorised, and the epoch the term ends. |
| `hotHex`, `hotScript` | The hot credential and whether it is a script. |
| `type` | `single-key`, `native-script`, `credential-manager`, `plutus-unknown` or `script-unknown`, or `null` if no hot credential is authorised yet. |
| `keyHashes`, `threshold` | The signing keys and how many must sign a vote. |
| `hotNftAddress`, `hotNftUnit` | Credential manager only. |
| `script` | Native script only: the script, as cardano-cli JSON. |
| `notes` | One-line explanations. Relay them to the user in plain words. |

## Step 3: handle each type

- **`single-key`**: one key signs every vote. Nothing more to ask.
- **`native-script`**: done. The script came from the chain.
- **`credential-manager`**: done. The hot NFT and its voting group came from the chain.
- **`script-unknown`**: the hot credential is a script that has never voted, so the chain doesn't show it yet. Ask the user for the native script file they used when authorising the hot credential (`hot-script.json` or similar, a JSON file starting with `{"type": …}`). It contains only public key hashes, so it is safe to share. Then run:
  ```bash
  node setup.js detect mainnet <cold> --script <file>
  ```
  If instead they use Intersect's credential manager and haven't voted yet, ask for the hot NFT's address and asset unit (from their init transaction or an explorer), then run:
  ```bash
  node setup.js detect mainnet <cold> --nft-address <addr1…> --nft-unit <policy+name hex>
  ```
- **`plutus-unknown`**: a Plutus hot credential that is not the credential manager, or whose NFT wasn't found. Ask for the hot NFT address and unit as above. If it isn't Intersect's credential manager, tell the user it **isn't supported yet**, and stop.
- **`type: null`**: no hot credential is authorised. The member must authorise one first; that's outside this tool.

Then show the user the signing keys (first and last 8 characters are enough) and ask whose each one is, unless they already told you. A person may hold no key (writers and reviewers). Leaving a key unassigned is allowed: that holder then picks their key from a list when they sign.

If the user doesn't know whose key is whose, each holder can compute their own key hash on their offline machine and compare:
- **cardano-cli hot key:** `cardano-cli conway governance committee key-hash --verification-key-file hot.vkey`
- **credential-manager voting key:** the key hash in their voting certificate. It also shows in any `.witness` they have made before.

## Step 4: write the settings draft and save it

Write a draft file outside the repository, for example `settings.draft.json`:

```json
{
  "member": {
    "name": "<Q2>",
    "authorName": "<Q2, or another name for the rationale's author field>",
    "coldCredentialHex": "<coldHex from detect>"
  },
  "network": "mainnet",
  "people": [
    { "id": "alex",  "name": "Alex",  "admin": true, "keyHash": "<56 hex, from keyHashes>" },
    { "id": "sam",   "name": "Sam",                  "keyHash": "<…>" },
    { "id": "robin", "name": "Robin" }
  ],
  "credential": { "type": "<type from detect>" }
}
```

Fill in `credential` for the type:
- **single-key:** `{ "type": "single-key" }`
- **native-script:** `{ "type": "native-script", "script": <script from detect, as JSON> }`
- **credential-manager:** `{ "type": "credential-manager", "hotNftAddress": "<…>", "hotNftUnit": "<…>" }`

The rules (the save checks them all):
- `id`: lower-case letters, digits and hyphens, unique. An id belongs to one person: never give a new person an old id.
- At least one `"admin": true`. Admins can reset passwords and change a vote that has already been cast.
- `keyHash`: one of `keyHashes`.
- Enough people must have a key for a vote to reach `threshold`.
- `network`: `mainnet` or `preprod`. For the local test network, `devnet`, also add `"koiosUrl": "http://127.0.0.1:3470/api/v1"` and pass `--koios` to `detect`.

Save it. This checks the draft and checks it against the chain again, then writes `settings.json`:

```bash
DATA_DIR=<data folder> node setup.js save settings.draft.json      # PowerShell: $env:DATA_DIR="<data folder>"; node setup.js save settings.draft.json
```

It writes `<DATA_DIR>/settings.json` (default `./data/settings.json`), or `SETTINGS_FILE` if that is set. It refuses to overwrite an existing file. Afterwards, delete the draft.

It also prints a **one-time password for each person, once**. They are secrets. Let the user run the save command in their own terminal, or tell them that you will see the passwords. Each person must choose their own at the first login, and until then nothing else works.

**Alternative:** start the server without a settings file and send the user the setup page link it prints (`/setup?token=…`). It is the same process in a browser. Use this when the server runs somewhere you can't run commands, such as Render (see [On Render](#on-render)).

## Step 5: secrets

The user sets these themselves; you tell them how. One IPFS provider is required, and two give two copies.

| Variable | How the user gets it |
|---|---|
| `FILEBASE_KEY`, `FILEBASE_SECRET` | filebase.com → Access Keys. |
| `FILEBASE_BUCKET` | filebase.com → Buckets → create one with **IPFS** as the network. Use its name. |
| `PINATA_JWT` | app.pinata.cloud → API Keys → new key with `org:files:write`. Use the JWT. |
| `FEE_SKEY` (recommended) | The `cborHex` from a payment `.skey` made **only for this** (`cardano-cli address key-gen`). Without it, the tool creates a fee wallet key in `<DATA_DIR>/fee-wallet.json`. That's fine on a private disk, but keep that file out of git and backups others can read. |
| `DISCORD_WEBHOOK` (optional) | Discord channel → Edit channel → Integrations → Webhooks → New → Copy URL. |

Where the user sets them:
- **This computer, PowerShell:** `$env:FILEBASE_KEY = "…"` in the window that will run the server. That lasts for the window only. For a lasting setting: `[Environment]::SetEnvironmentVariable("FILEBASE_KEY", "…", "User")`, then open a new window.
- **This computer, bash or zsh:** `export FILEBASE_KEY=…`, or put it in a file the user keeps out of git and `source`s.
- **Render:** the service → Environment → Add environment variable.

To check without seeing the values, start the server and look at the setup page's environment box, or run this. It prints only true or false:

```bash
node -e 'for (const k of ["FILEBASE_KEY","FILEBASE_SECRET","FILEBASE_BUCKET","PINATA_JWT","FEE_SKEY","DISCORD_WEBHOOK"]) console.log(k, !!process.env[k])'
```

## Step 6: start and verify

```bash
DATA_DIR=<data folder> npm start           # PowerShell: $env:DATA_DIR="<data folder>"; npm start
```

Check:
1. The log shows `✅  Countersign running → http://localhost:3456`. With `PORT` set, it's that port. Only this computer can open it unless `HOST=0.0.0.0` is set (see [On your own server](#on-your-own-server)).
2. `curl -s localhost:3456/api/members` lists the people and `"credentialType"` is the detected type.
3. The user opens the address, logs in with their one-time password and chooses their own. Everyone else does the same.

## Step 7: fund the fee wallet

Print its address (with the same `DATA_DIR` and `FEE_SKEY` as the server):

```bash
DATA_DIR=<data folder> node -e 'console.log(require("./feewallet").loadWallet(process.env.DATA_DIR || "data").address)'
```

The user sends it **5 ada or more in one payment**. Fees come from one output: 5 ada needed for the credential manager, 3 otherwise. The address and balance also show in the tool's vote panel.

## On your own server

By default only the server itself can open the tool. For the team to reach it:
1. Set `HOST=0.0.0.0` and a `DATA_DIR` on a disk that is kept and backed up.
2. Put HTTPS in front of it, with a reverse proxy such as Caddy or nginx. Never let people log in over plain HTTP. If the proxy runs on the same machine, leave `HOST` unset, so the proxy is the only way in.
3. Behind a proxy, set `CLIENT_IP_HEADER` to the header in which the proxy puts the visitor's real address, for example `x-forwarded-for`. Without it, all visitors share one limit on wrong passwords. The proxy must set this header itself, not pass on what the visitor sent.
4. Set `PUBLIC_URL` to the tool's address if Discord messages are used.

## On Render

1. The user pushes this repository to their GitHub, or forks it.
2. Render → New → Blueprint → that repository. `render.yaml` sets a paid instance, a 1 GB disk at `/data` and `DATA_DIR=/data`.
3. The user enters the secrets in the service's Environment page (Step 5).
4. After the first deploy, the log prints the setup link. Send the user to `https://<service>.onrender.com/setup?token=<token from the log>`, and tell them what to enter, using the answers from your questions and the detect results. Run `node setup.js detect` locally first, so you can tell them exactly what the page should show.

## Before the first real vote: tell the user

- **Every signer checks `body.json` offline before signing:** the voter, each action ID, each vote, and each anchor's URL and hash against the rationale they reviewed. The page `check.html`, downloaded from the vote panel, shows all of this offline. Compare its checksum with `CHECKSUMS.txt` on GitHub. See "Check before you sign" in the README. This check is what keeps a compromised server from getting a different vote signed.
- **If Submit errors or times out, clicking Submit again is safe.** Countersign checks the chain first and sends the same transaction again. If it says that an earlier, different vote could still arrive, wait until the time it names.
- **`body.json` works for three days.** Sign and submit within that time. After that, the tool makes a new one.
- Single-key and native-script members: Countersign has been tested for these only on a local test network so far. Suggest a supervised first vote.

## Troubleshooting

| Message | Meaning and fix |
|---|---|
| `No committee member with this cold credential` | Wrong value or wrong network. |
| `No hot credential is authorised yet` | The member must authorise a hot credential first. |
| `The native script you gave hashes to …, not to the hot credential …` | Wrong script file. Ask for the one used in the authorisation certificate. |
| `No set of signers can satisfy this script now` | The script's time locks exclude the current slot (expired, or not yet valid). |
| `… already exists; delete it first` | `settings.json` exists. To redo the setup, the user deletes it (confirm with them first). |
| `Settings problem: …` at start | `settings.json` breaks a rule; the message names it. Fix the file. |
| Someone lost their password | An administrator makes a new one-time password in the tool. If the only administrator lost theirs, see "First run" in the README. |
| Others can't open the tool | `HOST` isn't set. See [On your own server](#on-your-own-server). |
| `No IPFS provider is configured` | Step 5 isn't done, or the server was started in a window without the variables. |
| `Fix these first: … conclusion does not say …` | The rationale's vote and conclusion disagree. A writing issue for the user, not a setup issue. |
| `The fee address's largest ada-only UTxO has less than 3 ada` (5 for the credential manager) | Fund the fee wallet in one payment (Step 7). |

## Upgrading an earlier version

Follow "Upgrading from an earlier version?" in the README before you update. Finish or cancel a vote that is being signed first, and tell the user that internal votes on open drafts have to be given again if the old version came without `check.html`. `npm test` checks the new copy. It needs no keys and no network.

## Try it without a real seat

`devnet/` has a local test network with example members of every type, but it needs the Sandbox ledger emulator, which is not part of this repository. Without it, use preprod if the user has a test seat there.
