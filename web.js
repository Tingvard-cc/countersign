// What every server here (server.js, setup.js) shares: safe answers, size limits, visitor addresses.
"use strict";
const http = require("node:http"), fs = require("node:fs");

class Refuse extends Error { constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; } }

// Where to listen. Only this computer can reach the tool unless HOST says otherwise (HOST=0.0.0.0 on a hosted server).
// Render needs it open, and always sets RENDER.
const HOST = process.env.HOST || (process.env.RENDER ? "0.0.0.0" : "127.0.0.1");
const shownHost = HOST === "0.0.0.0" || HOST === "::" || HOST === "127.0.0.1" ? "localhost" : HOST;

// Behind a hosting service's proxy every visitor seems to come from the same address. CLIENT_IP_HEADER names the header in which
// the proxy puts the real one. Set it only if the proxy always overwrites or appends to that header: anyone can send one otherwise.
// If it holds a list, the last entry counts, because that is the one the proxy added.
const IP_HEADER = String(process.env.CLIENT_IP_HEADER || "").trim().toLowerCase();
function clientIp(req) {
  const h = IP_HEADER && req.headers[IP_HEADER];
  return (h && String(h).split(",").pop().trim().slice(0, 64)) || req.socket.remoteAddress || "?";
}

async function readBody(req, max) {
  const parts = []; let size = 0;
  if (Number(req.headers["content-length"]) > max) throw new Refuse(413, "Too large.");
  for await (const c of req) { size += c.length; if (size > max) throw new Refuse(413, "Too large."); parts.push(c); }
  return Buffer.concat(parts).toString("utf8");
}
// A JSON object from the request. Anything else (null, a list, text) is refused, so callers can read fields safely.
async function readJson(req, max = 16e3) {
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) throw new Refuse(415, "JSON only.");
  let b; try { b = JSON.parse(await readBody(req, max) || "{}"); } catch (e) { throw e instanceof Refuse ? e : new Refuse(400, "Bad request."); }
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new Refuse(400, "Bad request.");
  return b;
}

const SAFE = { "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" };
const json = (res, status, obj) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...SAFE }); res.end(JSON.stringify(obj)); };
// The pages keep their scripts inside them, so inline scripts are allowed; everything from elsewhere is not, except pictures from `images`.
function page(res, file, images = "") {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...SAFE,
    "Content-Security-Policy": `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: ${images}; form-action 'none'; base-uri 'none'; frame-ancestors 'none'` });
  res.end(fs.readFileSync(file));
}

// A server that a bad request can't stop: whatever goes wrong in `handle` is answered, never thrown.
function serve(handle) {
  return http.createServer(async (req, res) => {
    try {
      let url; try { url = new URL("http://x" + req.url); } catch { throw new Refuse(400, "Bad request."); }
      const origin = req.headers.origin;                            // another website's page may not send anything here
      if (req.method !== "GET" && req.method !== "HEAD" && origin !== undefined) {
        let from = null; try { from = new URL(origin).host; } catch {}
        if (from !== req.headers.host) throw new Refuse(403, "Requests from another website are refused.");
      }
      await handle(req, res, url);
    } catch (e) {
      const known = e instanceof Refuse;
      if (!known) console.error("  Request failed:", e);
      if (res.headersSent) { res.end(); return; }
      if (known && e.status === 413) res.setHeader("Connection", "close");
      json(res, known ? e.status : 500, { error: known ? e.message : "Something went wrong on the server. Its log has the details.", ...(e.extra || {}) });
    }
  });
}

// Writes a file so that a crash halfway leaves the old one intact.
let n = 0;
function writeFile(file, data, options = {}) {
  const tmp = `${file}.${process.pid}-${n++}.tmp`;
  try { fs.writeFileSync(tmp, data, options); fs.renameSync(tmp, file); }
  catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
// null if there is no such file; an error if it is there but unreadable. A damaged file must never pass for an empty one.
function readJsonFile(file) {
  let t; try { t = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  try { return JSON.parse(t); } catch { throw new Refuse(500, `The file ${require("node:path").basename(file)} on the server is damaged. Restore it from a backup.`); }
}

// The offline page as one file, with its scripts put inside: exactly what people download and what CHECKSUMS.txt is about.
const offlinePage = () => fs.readFileSync(__dirname + "/check.html", "utf8").replace(/<script src="([\w-]+\.js)"><\/script>/g, (_, js) => `<script>\n${fs.readFileSync(__dirname + "/" + js, "utf8").replace(/<\/script/gi, "<\\/script")}</script>`);

module.exports = { offlinePage, Refuse, HOST, shownHost, clientIp, readBody, readJson, json, page, serve, writeFile, readJsonFile, SAFE };
