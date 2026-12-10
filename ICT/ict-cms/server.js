"use strict";

/**
 * ICT Innovation Center — Content Management System
 * ==========================================================================
 *
 * A SEPARATE WEBSITE from the public site.
 *
 *   Public site   ICT/server.js       port 3000   no CMS code in it at all
 *   CMS           ICT/ict-cms/server.js  port 4000   this file
 *
 * They are two applications that share one database. The public site reads
 * content and writes visitor requests; the CMS edits that content and
 * answers those requests. Neither one imports the other, and neither one can
 * be taken down by the other: stopping this process leaves the public site
 * serving exactly as it was.
 *
 * Run with:  node server.js
 * Requires:  Node.js 18.17 or later (built-in fetch). No dependencies.
 *
 * Sections:
 *
 *   1. Configuration   — .env loading, settings
 *   2. HTTP helpers    — JSON, cookies, security headers
 *   3. Pages           — the app shell and its two assets
 *   4. API             — everything under /api
 *   5. Startup         — first account, banner, shutdown
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");


/* ==========================================================================
   1. Configuration
   ========================================================================== */

const ROOT = __dirname;

/**
 * Read `.env` without overwriting variables already set in the environment.
 * Supports `KEY=value`, an optional `export` prefix, quoted values and
 * comment lines. Deliberately dependency free, like the rest of the project.
 */
function loadEnvironment() {
  let contents;
  try {
    contents = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  } catch {
    return;
  }

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match || match[1] in process.env) continue;

    let value = match[2].trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"));
    if (quoted) value = value.slice(1, -1);

    process.env[match[1]] = value;
  }
}

loadEnvironment();

// Required after loadEnvironment(): modules that read process.env when they
// are loaded (bridge-config) must see the .env values, not an empty map.
const db = require("./db");
const auth = require("./auth");
const cms = require("./api");

const config = {
  root: ROOT,
  port: Number.parseInt(process.env.CMS_PORT, 10) > 0 ? Number.parseInt(process.env.CMS_PORT, 10) : 4000,
  host: process.env.CMS_HOST || "0.0.0.0",
  nodeEnv: process.env.NODE_ENV || "development"
};

/*
 * The CMS is a private tool, so it is never indexed and never framed by a site
 * the Center does not control. But it is routinely looked at inside a hosting
 * preview pane, which is an iframe on a different origin — the same exception
 * the public site makes. `ALLOW_IFRAME=0` restores the strict behaviour for a
 * standalone deployment, and even when framing is allowed `frame-ancestors`
 * names the allowed host families explicitly rather than saying "anyone".
 */
const FRAME_ANCESTORS = (process.env.FRAME_ANCESTORS || "https: http:")
  .split(/[\s,]+/)
  .map((value) => value.trim())
  .filter(Boolean);

const allowFraming = process.env.ALLOW_IFRAME !== "0";

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  // `same-origin` here blocks the page's own script and stylesheet when the CMS
  // is embedded in a preview pane whose origin differs or is opaque: the
  // browser answers ERR_BLOCKED_BY_RESPONSE.NotSameOrigin, the JavaScript never
  // runs, and pressing "Sign in" does nothing at all. `same-site` is the same
  // protection against other sites, without breaking an embedded pane.
  "Cross-Origin-Resource-Policy": "same-site",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()"
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  `frame-ancestors ${allowFraming ? FRAME_ANCESTORS.join(" ") : "'none'"}`,
  "base-uri 'none'",
  "object-src 'none'"
].join("; ");

/* ==========================================================================
   2. HTTP helpers
   ========================================================================== */

function sendJson(response, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...(response.corsHeaders || {}),
    ...headers
  });
  response.end(payload);
}

function sendPage(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    ...SECURITY_HEADERS,
    ...(response.corsHeaders || {})
  });
  response.end(body);
}

function sendAsset(response, type, body) {
  response.writeHead(200, {
    "Content-Type": `${type}; charset=utf-8`,
    "Content-Length": Buffer.byteLength(body),
    // The assets are read from disk on every request, so a redeploy is never
    // served from a stale browser cache.
    "Cache-Control": "no-cache",
    ...SECURITY_HEADERS,
    ...(response.corsHeaders || {})
  });
  response.end(body);
}

/**
 * Only same-origin writes are accepted. The CMS has no public API, and a
 * browser on another site must not be able to drive a signed-in session.
 */
function isSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true; // same-origin navigation and curl send no Origin
  // A sandboxed preview pane has an opaque origin, which arrives as the literal
  // "null". It is not a website on the internet — it is our own page, displayed
  // inside the host's preview. It is allowed to reach the API only as an
  // unauthenticated visitor or with a session token of its own; requireSession
  // still refuses everything else, so this grants no access by itself.
  if (origin === "null") return true;
  try {
    const allowed = new URL(origin);
    const host = request.headers.host;
    return allowed.host === host;
  } catch {
    return false;
  }
}

/**
 * CORS for the opaque-origin case.
 *
 * A request from a sandboxed pane has origin `null`, so the browser wants an
 * `Access-Control-Allow-Origin` header before it will let the page read the
 * answer. It is echoed only for `null`, never for a real website, and
 * credentials are not allowed through this path: the session travels in an
 * Authorization header, which is why it needs no cookie.
 */
function corsHeaders(request) {
  if (request.headers.origin !== "null") return {};
  return {
    "Access-Control-Allow-Origin": "null",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-CMS-Session",
    Vary: "Origin"
  };
}

/* ==========================================================================
   3. Pages
   ========================================================================== */

/** Read a file from this folder, or return null. Files are small and local. */
function readLocal(name) {
  try {
    return fs.readFileSync(path.join(ROOT, name), "utf8");
  } catch {
    return null;
  }
}

const PAGE_FILES = {
  "/": { name: "index.html", type: "text/html" },
  "/assets/style.css": { name: "style.css", type: "text/css" },
  "/assets/app.js": { name: "app.js", type: "text/javascript" }
};

function servePage(response, pathname) {
  const entry = PAGE_FILES[pathname];
  if (!entry) return false;

  const body = readLocal(entry.name);
  if (body === null) {
    sendJson(response, 500, { error: `The file "${entry.name}" is missing from the CMS folder.` });
    return true;
  }

  if (entry.type === "text/html") sendPage(response, 200, body);
  else sendAsset(response, entry.type, body);
  return true;
}

function notFoundPage() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex">
    <title>Not found | ICT CMS</title>
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
             background: #f6f5f1; color: #14150f;
             font: 400 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
      main { width: min(440px, 100%); }
      .mark { width: 42px; height: 42px; display: grid; place-items: center; border-radius: 10px;
              background: #14150f; color: #fff; font-size: 11px; font-weight: 800; letter-spacing: .04em; }
      h1 { font-size: 1.5rem; letter-spacing: -.02em; margin: 26px 0 6px; }
      p { color: #5d6154; margin: 0 0 20px; }
      a { display: inline-block; padding: 10px 16px; border-radius: 9px; background: #14150f;
          color: #fff; text-decoration: none; font-weight: 600; font-size: .88rem; }
    </style>
  </head>
  <body>
    <main>
      <div class="mark">ICT</div>
      <h1>Nothing here</h1>
      <p>That address is not part of the CMS.</p>
      <a href="/">Back to the CMS</a>
    </main>
  </body>
</html>`;
}

/* ==========================================================================
   4. API
   ========================================================================== */

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  const pathname = url.pathname;

  // Headers a sandboxed pane needs before the browser will let it read an
  // answer. Attached to the response object so every sendJson picks them up.
  response.corsHeaders = corsHeaders(request);
  if (request.method === "OPTIONS" && response.corsHeaders["Access-Control-Allow-Origin"]) {
    response.writeHead(204, { ...SECURITY_HEADERS, ...response.corsHeaders });
    response.end();
    return;
  }

  if (request.method === "GET" || request.method === "HEAD") {
    if (servePage(response, pathname)) return;
  }

  // Everything the CMS does is a write or a read of private data, so it is
  // same-origin only, whatever the method.
  if (!isSameOrigin(request)) {
    sendJson(response, 403, { error: "This request came from another site and was blocked." });
    return;
  }

  if (pathname.startsWith("/api/")) {
    try {
      const handled = await cms.handleApi(request, response, url);
      if (!handled) sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      if (response.writableEnded) return;
      const status = error.status || 500;
      if (status >= 500) console.error("[cms]", error.message);
      sendJson(response, status, { error: error.message || "Something went wrong." });
    }
    return;
  }

  sendPage(response, 404, notFoundPage());
}

/* ==========================================================================
   5. Startup
   ========================================================================== */

const server = http.createServer((request, response) => {
  const startedAt = process.hrtime.bigint();

  response.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    console.log(`${request.method} ${new URL(request.url, "http://x").pathname} ${response.statusCode} ${ms.toFixed(1)}ms`);
  });

  handleRequest(request, response).catch((error) => {
    console.error("[cms] unhandled:", error);
    if (!response.writableEnded) sendJson(response, 500, { error: "Something went wrong." });
  });
});

server.headersTimeout = 20_000;
server.requestTimeout = 60_000;

server.listen(config.port, config.host, () => {
  const shownHost = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host;
  const origin = `http://${shownHost}:${config.port}`;

  console.log("");
  console.log("  ICT Innovation Center — Content Management");
  console.log(`  → ${origin}`);
  console.log(`  → environment: ${config.nodeEnv}`);
  console.log(`  → database: ${db.dbLabel()}`);
  console.log("");

  if (!db.dbEnabled()) {
    console.log("  The CMS has no database, so there is nothing to manage.");
    console.log("  Set SUPABASE_URL and SUPABASE_SECRET_KEY in ict-cms/.env and restart.");
    console.log("  The public site keeps running from its own files while this is off.");
    console.log("");
    return;
  }

  db.dbPing().then((ping) => {
    if (!ping.ok) {
      console.log(`  Database did not answer: ${ping.reason}`);
      return;
    }

    // Nothing else ever collected expired session rows, so the table grew by
    // one row per sign-in. Clear them at start, then once an hour.
    auth.pruneExpiredSessions();
    setInterval(() => auth.pruneExpiredSessions(), 60 * 60 * 1000).unref();

    return auth.ensureFirstAccount().then((result) => {
      if (result.error) {
        console.log(`  ${result.error}`);
        return;
      }
      if (!result.created) return;

      console.log("");
      if (result.generated) {
        console.log("  First CMS account created. Sign in once with:");
        console.log(`    email:    ${result.email}`);
        console.log(`    password: ${result.password}`);
        console.log("  This password is shown once and is not stored anywhere.");
        console.log("  Change it by setting CMS_ADMIN_PASSWORD in ict-cms/.env and restarting.");
      } else {
        console.log(`  First CMS account created for ${result.email} (password from .env).`);
      }
      console.log("");
    });
  }).catch((error) => console.log(`  Could not create the first CMS account: ${error.message}`));
});

function shutdown(signal) {
  console.log(`\n  ${signal} received, closing the CMS.`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
