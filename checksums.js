// The SHA-256 of the offline page, exactly as it is downloaded, so anyone can check that their copy is genuine.
//   node checksums.js          writes CHECKSUMS.txt (run it whenever the page or its scripts changed)
//   node checksums.js --check  fails if CHECKSUMS.txt is out of date
"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), { offlinePage } = require("./web");
const FILE = path.join(__dirname, "CHECKSUMS.txt");
const text = `${crypto.createHash("sha256").update(offlinePage()).digest("hex")}  check.html
`;
if (!process.argv.includes("--check")) { fs.writeFileSync(FILE, text); console.log(text); }
else if (!fs.existsSync(FILE) || fs.readFileSync(FILE, "utf8") !== text) { console.error("CHECKSUMS.txt is out of date. Run: node checksums.js"); process.exitCode = 1; }
else console.log("checksums match");
