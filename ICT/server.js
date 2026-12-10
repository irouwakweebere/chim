"use strict";

/**
 * ICT Innovation Center — University of Nigeria, Nsukka
 * Website server: static files + request-intake API.
 *
 * Run with:  node server.js
 * Requires:  Node.js 18.17 or later (uses the built-in fetch API).
 *
 * No third-party dependencies. The file is organised in eight sections:
 *
 *   1. Configuration            — .env loading and settings
 *   2. HTTP helpers             — JSON responses, body reading, security
 *   3. Validation               — request schemas (single source of truth)
 *   4. Messages                 — email subject and body builders
 *   5. Delivery                 — Resend email, or the local JSONL store
 *   6. Rate limiting            — per-IP protection for the public forms
 *   7. Portal service desk       — student lookup, payments, tickets, staff
 *   8. Static files             — allow-list serving of the website
 *   9. Router and startup       — request handling, logging, shutdown
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

// The public site only needs the database layer. The CMS is a separate
// application in ict-cms/ with its own server; it is not part of this one.
// The two share the database and nothing else.
const db = require("./db");

/* ==========================================================================
   1. Configuration
   ========================================================================== */

const ROOT = __dirname;

/**
 * Read `.env` (if present) without overwriting variables already set in the
 * environment. Supports `KEY=value`, an optional `export` prefix, quoted
 * values, and comment lines. Deliberately dependency free.
 */
function loadEnvironment() {
  const envPath = path.join(ROOT, ".env");
  let contents;
  try {
    contents = fs.readFileSync(envPath, "utf8");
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
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted) value = value.slice(1, -1);

    process.env[match[1]] = value;
  }
}

loadEnvironment();

const EMAIL_MODES = new Set(["auto", "emailjs", "resend", "file"]);

const config = {
  root: ROOT,
  port: Number.parseInt(process.env.PORT, 10) > 0 ? Number.parseInt(process.env.PORT, 10) : 3000,
  host: process.env.HOST || "0.0.0.0",
  nodeEnv: (process.env.NODE_ENV || "development").toLowerCase(),
  get isProduction() {
    return this.nodeEnv === "production";
  },
  emailMode: EMAIL_MODES.has((process.env.EMAIL_MODE || "auto").toLowerCase())
    ? (process.env.EMAIL_MODE || "auto").toLowerCase()
    : "auto",
  resendApiKey: (process.env.RESEND_API_KEY || "").trim(),
  resendFromEmail: (process.env.RESEND_FROM_EMAIL || "").trim(),
  resendApiUrl: (process.env.RESEND_API_URL || "https://api.resend.com").replace(/\/+$/, "") + "/emails",
  // EmailJS: a service + template + key pair. The template must use the
  // variables this server fills in (see emailJsMessage below), so the wording
  // of the email is edited in the EmailJS dashboard, not in this file.
  emailjsServiceId: (process.env.EMAILJS_SERVICE_ID || "").trim(),
  emailjsTemplateId: (process.env.EMAILJS_TEMPLATE_ID || "").trim(),
  emailjsPublicKey: (process.env.EMAILJS_PUBLIC_KEY || "").trim(),
  emailjsPrivateKey: (process.env.EMAILJS_PRIVATE_KEY || "").trim(),
  emailjsApiUrl: (process.env.EMAILJS_API_URL || "https://api.emailjs.com/api/v1.0").replace(/\/+$/, ""),
  innovationEmail: (process.env.INNOVATION_EMAIL || "ict@unn.edu.ng").trim(),
  allowedOrigins: (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data"),
  maxBodyBytes: 64 * 1024,
  maxUploadBytes: 4 * 1024 * 1024,
  rateLimit: { windowMs: 10 * 60 * 1000, max: 12 },
  lookupRateLimit: { windowMs: 10 * 60 * 1000, max: 25 },

  // --- Portal service desk ------------------------------------------------
  // Access code for the staff dashboard (?page=staff). When it is not set a
  // random code is generated at startup and printed to the console.
  staffAccessCode: (process.env.STAFF_ACCESS_CODE || "").trim(),
  // The Innovation Unit runs its own desk with its own access code.
  innovationAccessCode: (process.env.INNOVATION_ACCESS_CODE || "").trim(),
  // The Zoom account the Innovation Unit books meeting rooms on.
  zoomAccount: (process.env.ZOOM_ACCOUNT || "ict.zoom1@unn.edu.ng").trim(),
  // Optional join link template. {room} is replaced with the room name.
  zoomLinkTemplate: (process.env.ZOOM_LINK || "").trim(),
  // Zoom Server-to-Server OAuth credentials. When all three are present the
  // server creates a real scheduled meeting on `zoomAccount` after an officer
  // confirms a booking; when they are absent the dashboard records the booking
  // and says plainly that Zoom was not created, rather than pretending.
  zoomAccountId: (process.env.ZOOM_ACCOUNT_ID || "").trim(),
  zoomClientId: (process.env.ZOOM_CLIENT_ID || "").trim(),
  zoomClientSecret: (process.env.ZOOM_CLIENT_SECRET || "").trim(),
  // How long the reservation runs. Matches the four-hour meeting block.
  zoomMeetingDurationMinutes: Number(process.env.ZOOM_DURATION_MINUTES || 240) || 240,
  // The Innovation officer works in the CMS, which is a separate application
  // talking to the same database. Accepting a booking has to happen here, on
  // the site that owns the Zoom call and the inbox, so the CMS proves who it
  // is with this shared secret. Both .env files must agree; when it is empty
  // the bridge is closed and the CMS cannot accept bookings — it says so
  // rather than showing a button that cannot work.
  bridgeToken: (process.env.INTERNAL_BRIDGE_TOKEN || "").trim(),
  // Every unit desk needs a code. They come from UNIT_ACCESS_CODES as
  // "website=111111,webometrics=222222"; any unit left out gets a random code
  // printed at startup so nobody is locked out.
  unitAccessCodes: (process.env.UNIT_ACCESS_CODES || "").trim(),
  // Student records: a JSON file exported from the university, or the sample
  // dataset built into this file. See loadStudentRecords().
  studentRecordsFile: (process.env.STUDENT_RECORDS_FILE || "").trim(),

  // Payments. `opay` sends the student to OPay's hosted checkout; `onsite`
  // turns card payment off and collects fees at the Center.
  //
  // When `opay` is selected but no keys are present, DOCUMENTED DEMO MODE
  // takes over: the card option opens a checkout that is marked, in the page
  // and in the data, as a demonstration — no money moves and no provider is
  // contacted. It disappears the moment OPAY_* keys are supplied, and it can
  // never be reached when PAYMENT_MODE=onsite.
  // `opay` is the live gateway. Without OPay credentials the site does not
  // pretend to take card payments: fees are collected onsite instead.
  paymentMode: ["opay", "onsite"].includes((process.env.PAYMENT_MODE || "").toLowerCase())
    ? process.env.PAYMENT_MODE.toLowerCase()
    : "opay",
  opayMerchantId: (process.env.OPAY_MERCHANT_ID || "").trim(),
  // The public key is sent as the Bearer token on cashier/create.
  opayPublicKey: (process.env.OPAY_PUBLIC_KEY || "").trim(),
  // The private key signs every other call (status query, callback checks).
  opayPrivateKey: (process.env.OPAY_PRIVATE_KEY || "").trim(),
  // Sandbox by default so no real money moves until the Center says so.
  opayBaseUrl: (process.env.OPAY_BASE_URL || "https://testapi.opaycheckout.com").replace(/\/+$/, ""),

  // Bank account shown for "pay by transfer". Replace with the Center's
  // official account before going live.
  transferAccount: {
    bank: process.env.PAYMENT_BANK_NAME || "Zenith Bank",
    accountName: process.env.PAYMENT_ACCOUNT_NAME || "ICT Innovation Center, UNN",
    accountNumber: process.env.PAYMENT_ACCOUNT_NUMBER || "1012345678"
  }
};

/* ==========================================================================
   2. HTTP helpers
   ========================================================================== */

/*
 * The page is routinely shown inside a hosting preview pane (an iframe on a
 * different origin), so it must be frameable. `ALLOW_IFRAME=0` restores the
 * old clickjacking-hardened behaviour for a standalone deployment, and even
 * when framing is allowed the app is never framed by an arbitrary site:
 * `frame-ancestors` lists the preview host family explicitly.
 */
const FRAME_ANCESTORS = (process.env.FRAME_ANCESTORS || "https: http:")
  .split(/[\s,]+/)
  .map((value) => value.trim())
  .filter(Boolean);

const allowFraming = process.env.ALLOW_IFRAME !== "0";

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  ...(allowFraming ? {} : { "X-Frame-Options": "DENY" })
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  `frame-ancestors ${allowFraming ? FRAME_ANCESTORS.join(" ") : "'none'"}`
].join("; ");

function sendJson(response, status, body, extraHeaders = {}) {
  if (response.writableEnded || response.destroyed) return;
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...extraHeaders
  });
  response.end(payload);
}

function sendHtml(response, status, html) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
    "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    ...SECURITY_HEADERS
  });
  response.end(html);
}

/**
 * Read and parse a JSON request body with a hard size limit.
 * Rejects with an error carrying `status` so the router can answer correctly.
 */
function readJsonBody(request, limit = config.maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      const error = new Error(message);
      error.status = status;
      reject(error);
    };

    request.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        request.resume();
        fail(413, "This request is too large. Please shorten your message and try again.");
        return;
      }
      chunks.push(chunk);
    });

    request.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const error = new Error("Please submit a valid request.");
        error.status = 400;
        reject(error);
      }
    });

    request.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

/**
 * Decode a URL pathname without throwing on malformed percent-encoding.
 * Returns `null` when the path cannot be decoded, so the router answers 400
 * instead of letting a `URIError` take the whole process down.
 */
function safeDecodePathname(url) {
  let pathname;
  try {
    pathname = new URL(url, "http://localhost").pathname;
  } catch {
    return null;
  }
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function requestHostname(request) {
  const candidates = [request.headers["x-forwarded-host"], request.headers.host];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    const first = candidate.split(",")[0].trim();
    try {
      return new URL(`http://${first}`).host.toLowerCase();
    } catch {
      /* keep looking */
    }
  }
  return "";
}

function parseOrigin(origin) {
  try {
    const parsed = new URL(origin);
    return { host: parsed.host.toLowerCase(), protocol: parsed.protocol, hostname: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

/**
 * Defence in depth for the JSON endpoints. The API is cookie-free, so this is
 * an anti-abuse measure rather than a CSRF boundary: cross-site form posts and
 * scripted spam are rejected, while requests from the same origin (including
 * behind a reverse proxy that reports `x-forwarded-host`) are accepted.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

/**
 * In development the site is often opened from a different local port — VS
 * Code Live Server (5500), `python -m http.server` (8000) or straight from
 * disk (`file://`, which sends `Origin: null`). Those pages are still ours, so
 * while NODE_ENV is not production they may call the API. Production keeps the
 * strict same-origin rule.
 */
function isDevelopmentOrigin(origin) {
  if (config.isProduction) return false;
  if (origin === "null") return true; // file://
  const parsed = parseOrigin(origin);
  return Boolean(parsed && LOOPBACK_HOSTS.has(parsed.hostname));
}

function isAllowedOrigin(request, allowedOrigins = config.allowedOrigins) {
  const origin = request.headers.origin;
  if (!origin) return true; // Non-browser client (curl, monitoring, server-to-server).
  if (isDevelopmentOrigin(origin)) return true;

  const parsed = parseOrigin(origin);
  if (!parsed) return false;

  const hostHeader = requestHostname(request);
  if (!hostHeader) return false;

  if (parsed.host === hostHeader) return true;

  for (const allowed of allowedOrigins) {
    const allowedOrigin = parseOrigin(allowed);
    if (allowedOrigin && allowedOrigin.host === parsed.host) return true;
  }

  // Tolerate proxies that switch http/https or add a default port.
  return parsed.hostname === hostHeader.split(":")[0] && (parsed.protocol === "http:" || parsed.protocol === "https:");
}

function clientIp(request) {
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded) return forwarded.split(",")[0].trim();
  return (request.socket && request.socket.remoteAddress) || "unknown";
}

/* ==========================================================================
   3. Validation
   --------------------------------------------------------------------------
   The option lists below are the single source of truth for the dropdowns in
   `index.html`. If they drift apart, requests fail with confusing errors —
   that is exactly the bug that used to break every student-portal submission,
   so the lists live here and are copied verbatim into the form markup.
   ========================================================================== */

const GENDER_OPTIONS = ["Female", "Male", "Prefer not to say"];

const WEBSITE_TYPES = [
  "Business or organization",
  "Personal portfolio",
  "Online store",
  "School or educational",
  "Other"
];

const DEVICE_TYPES = [
  "Laptop",
  "Desktop computer",
  "Printer",
  "Other computer appliance"
];

const PORTAL_ISSUE_TYPES = [
  "Cannot log in or access my account",
  "Student profile",
  "Change of email",
  "Upgrade of level",
  "Adding of course",
  "Dropping of course",
  "Extra unit (Final Year)",
  "Late course registration"
];

const SERVICE_SCHEMAS = {
  contact: {
    required: ["name", "gender", "email", "department", "description"],
    fields: { name: 120, gender: 40, email: 120, department: 120, description: 3000 },
    options: {}
  },
  software: {
    required: [
      "name", "gender", "phone", "email", "department",
      "websiteType", "timeline", "features", "description"
    ],
    fields: {
      name: 120, gender: 40, phone: 30, email: 120, department: 120, websiteType: 80,
      timeline: 120, features: 3000, description: 3000, domainHosting: 1000
    },
    options: { websiteType: WEBSITE_TYPES }
  },
  hardware: {
    required: ["name", "gender", "phone", "email", "deviceType", "makeModel", "issue"],
    fields: {
      name: 120, gender: 40, phone: 30, email: 120, department: 120, deviceType: 80,
      makeModel: 160, issue: 3000, details: 1500
    },
    options: { deviceType: DEVICE_TYPES }
  },
  portal: {
    required: [
      "name", "gender", "email", "phone", "registrationNumber",
      "department", "issueType", "description"
    ],
    fields: {
      name: 120, gender: 40, email: 120, phone: 30, registrationNumber: 40,
      department: 120, issueType: 80, description: 3000
    },
    options: { issueType: PORTAL_ISSUE_TYPES }
  },
  training: {
    required: ["name", "gender", "email", "guardianName", "guardianPhone", "course"],
    fields: {
      name: 120, gender: 40, email: 120, phone: 30,
      guardianName: 120, guardianPhone: 30, course: 20
    },
    options: { course: ["basic", "coding"] }
  }
};

const OPTION_LABELS = {
  websiteType: "website type",
  deviceType: "device type",
  issueType: "portal issue",
  course: "course"
};

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Is this a usable email address?
 *
 * The local part and domain are restricted to the characters addresses really
 * use. The old pattern was `[^\s@]+@[^\s@]+\.[A-Za-z]{2,}`, which treats `<`
 * and `>` as ordinary letters — so `<img/src=x/onerror=alert(1)>@a.bb` passed
 * as a valid address and was stored and echoed back.
 */
function isEmailAddress(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length > 120) return false;
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(trimmed);
}

function isPhoneNumber(value) {
  return typeof value === "string" && /^[+()\d][\d\s().-]{5,28}$/.test(value.trim());
}

/**
 * The portal form historically posted `Email` with a capital E. Keep accepting
 * that spelling so cached copies of the old page keep working.
 */
function normalizePayload(payload) {
  if (!isPlainObject(payload)) return payload;
  const normalized = { ...payload };
  if (typeof normalized.Email === "string" && typeof normalized.email !== "string") {
    normalized.email = normalized.Email;
  }
  delete normalized.Email;
  return normalized;
}

function hasControlCharacters(value) {
  return Object.values(value).some(
    (content) => typeof content === "string" && CONTROL_CHARACTERS.test(content)
  );
}

/**
 * Human names for the booking form's required fields, so a validation failure
 * can point at the one that is missing. A message that says "complete all
 * required fields" when a single field is blank makes the visitor re-read the
 * whole form.
 */
const REQUIRED_FIELD_NAMES = {
  name: "your full name",
  gender: "your gender",
  phone: "your phone number",
  email: "your email address",
  department: "your department",
  description: "a short description",
  meetingType: "where the meeting will hold"
};

function validateMeeting(payload) {
  const value = normalizePayload(payload);
  if (!isPlainObject(value)) return "Please submit a valid request.";

  const required = ["name", "gender", "phone", "email", "department", "description", "meetingType"];
  for (const key of required) {
    if (typeof value[key] !== "string" || !value[key].trim()) {
      // Say which one, rather than making the visitor hunt through the form.
      return `Please provide ${REQUIRED_FIELD_NAMES[key] || "all required fields"}.`;
    }
  }

  if (!isEmailAddress(value.email)) return "Please enter a valid email address.";
  if (!isPhoneNumber(value.phone)) return "Please enter a valid phone number.";
  if (!GENDER_OPTIONS.includes(value.gender)) return "Choose a valid gender option.";
  if (!["facility", "outside"].includes(value.meetingType)) return "Choose a valid meeting type.";

  if (value.meetingType === "outside") {
    if (typeof value.location !== "string" || !value.location.trim()) {
      return "Please provide the meeting location.";
    }
  }

  const limits = { name: 120, phone: 30, email: 120, department: 120, description: 3000, location: 240 };
  for (const [key, maxLength] of Object.entries(limits)) {
    if (value[key] === undefined || value[key] === null) continue;
    if (typeof value[key] !== "string" || value[key].length > maxLength) {
      return "One or more fields are invalid or exceed the allowed length.";
    }
  }

  if (hasControlCharacters(value)) return "One or more fields contain characters that are not allowed.";

  return null;
}

function validateServiceRequest(payload) {
  const value = normalizePayload(payload);
  if (!isPlainObject(value)) return "Please submit a valid request.";

  const serviceType = typeof value.serviceType === "string" ? value.serviceType.trim() : "";
  if (!Object.hasOwn(SERVICE_SCHEMAS, serviceType)) return "Choose a valid service request type.";
  const schema = SERVICE_SCHEMAS[serviceType];

  for (const key of schema.required) {
    if (typeof value[key] !== "string" || !value[key].trim()) {
      // `schema.fields` carries a human label for each key; use it.
      const field = (schema.fields || []).find((entry) => entry.key === key);
      return `Please provide ${field && field.label ? field.label.toLowerCase() : key}.`;
    }
  }

  if (!isEmailAddress(value.email)) return "Please enter a valid email address.";
  if (value.phone !== undefined && value.phone.trim() && !isPhoneNumber(value.phone)) {
    return "Please enter a valid phone number.";
  }
  if (!GENDER_OPTIONS.includes(value.gender)) return "Choose a valid gender option.";

  for (const [key, maxLength] of Object.entries(schema.fields)) {
    if (value[key] === undefined || value[key] === null) continue;
    if (typeof value[key] !== "string" || value[key].length > maxLength) {
      return "One or more fields are invalid or exceed the allowed length.";
    }
  }

  for (const [key, choices] of Object.entries(schema.options)) {
    if (!choices.includes(value[key])) {
      return `Choose a valid ${OPTION_LABELS[key] || key}.`;
    }
  }

  if (hasControlCharacters(value)) return "One or more fields contain characters that are not allowed.";

  return null;
}

/* ==========================================================================
   4. Messages
   ========================================================================== */

/** The full markup of one unit card, from its <article> to its </article>. */
function findUnitCard(html, unitId) {
  const marker = `data-unit="${unitId}"`;
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.lastIndexOf("<article", at);
  const end = html.indexOf("</article>", at);
  if (start < 0 || end < 0) return null;
  return html.slice(start, end + "</article>".length);
}

/**
 * HTML-escape a value for interpolation into markup.
 *
 * This is the single escaper for the whole file. It used to be declared twice
 * (here and further down with a regex body); the second declaration won for
 * every caller, which meant the version a reader found first was not the one
 * that ran. It also has to survive non-strings — content values come from the
 * database and may be null.
 */
function escapeHtml(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function renderText(heading, details) {
  return `${heading}\n\n${details.map(([label, value]) => `${label}: ${value}`).join("\n\n")}`;
}

function renderHtml(heading, details, receivedAt) {
  const rows = details
    .map(
      ([label, value]) => `
        <tr>
          <th align="left" style="padding:10px 14px;border-bottom:1px solid #e5e5e5;vertical-align:top;width:210px;font:600 13px Arial,sans-serif;color:#111;">${escapeHtml(label)}</th>
          <td style="padding:10px 14px;border-bottom:1px solid #e5e5e5;font:400 13px/1.6 Arial,sans-serif;color:#222;white-space:pre-wrap;">${escapeHtml(value)}</td>
        </tr>`
    )
    .join("");

  return `<!doctype html>
<html lang="en"><body style="margin:0;padding:24px;background:#f5f5f5;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;border-radius:8px;">
    <tr><td style="padding:22px 24px;border-bottom:1px solid #e5e5e5;">
      <div style="font:700 11px Arial,sans-serif;letter-spacing:1.4px;color:#111;">ICT INNOVATION CENTER</div>
      <div style="font:400 11px Arial,sans-serif;color:#555;margin-top:3px;">University of Nigeria, Nsukka</div>
      <h1 style="margin:14px 0 0;font:700 20px Arial,sans-serif;color:#111;">${escapeHtml(heading)}</h1>
      <div style="font:400 12px Arial,sans-serif;color:#666;margin-top:6px;">Received ${escapeHtml(receivedAt)}</div>
    </td></tr>
    <tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table></td></tr>
    <tr><td style="padding:16px 24px;font:400 11px/1.6 Arial,sans-serif;color:#666;">
      Sent automatically by the ICT Innovation Center website. Reply directly to this email to answer the sender.
    </td></tr>
  </table>
</body></html>`;
}

function meetingMessage(payload, receivedAt = new Date()) {
  const typeLabel = payload.meetingType === "outside" ? "On-site meeting" : "Facility meeting";
  const details = [
    ["Meeting type", typeLabel],
    ["Name", clean(payload.name)],
    ["Gender", payload.gender],
    ["Email", clean(payload.email)],
    ["Phone number", clean(payload.phone)],
    ["Department / company", clean(payload.department)],
    ...(payload.meetingType === "outside" ? [["Location", clean(payload.location)]] : []),
    ["Meeting description", clean(payload.description)],
    ["Submitted", receivedAt.toISOString()]
  ];

  const heading = `New ${payload.meetingType === "outside" ? "on-site" : "facility"} meeting request`;
  return {
    kind: "meeting",
    subject: `Meeting request — ${clean(payload.name)}`,
    replyTo: clean(payload.email),
    heading,
    details,
    text: renderText(heading, details),
    html: renderHtml(heading, details, receivedAt.toUTCString())
  };
}

const SERVICE_LABELS = {
  contact: "contact message",
  software: "Software Unit request",
  hardware: "Hardware Unit request",
  portal: "Portal Unit request",
  training: "Training Unit registration"
};

const COURSE_NAMES = {
  basic: "Basic Computer (₦25,000)",
  coding: "Coding (₦35,000)"
};

const DETAIL_LABELS = [
  ["name", "Name"],
  ["gender", "Gender"],
  ["email", "Email"],
  ["phone", "Phone number"],
  ["guardianName", "Guardian’s name"],
  ["guardianPhone", "Guardian’s phone number"],
  ["department", "Department / company"],
  ["registrationNumber", "Student registration number"],
  ["websiteType", "Website type"],
  ["timeline", "Expected timeline"],
  ["features", "Pages and features"],
  ["deviceType", "Device type"],
  ["makeModel", "Make and model"],
  ["issueType", "Portal issue"],
  ["course", "Course"],
  ["issue", "Issue description"],
  ["description", "Description"],
  ["domainHosting", "Domain or hosting details"],
  ["details", "Additional details"]
];

function serviceMessage(payload, receivedAt = new Date()) {
  const labelOverrides = {};
  const valueOverrides = {};

  if (payload.serviceType === "software") {
    // For software requests "description" describes the project, not the message.
    labelOverrides.description = "Project description";
  }
  if (payload.serviceType === "training") {
    labelOverrides.description = "Additional notes";
    valueOverrides.course = COURSE_NAMES[payload.course] || clean(payload.course);
  }

  const details = [];
  for (const [key, label] of DETAIL_LABELS) {
    const value = key in valueOverrides ? valueOverrides[key] : clean(payload[key]);
    if (!value) continue;
    details.push([labelOverrides[key] || label, value]);
  }
  details.push(["Submitted", receivedAt.toISOString()]);

  const label = SERVICE_LABELS[payload.serviceType] || "request";
  const heading = `New ${label}`;
  const subject = `${label[0].toUpperCase()}${label.slice(1)} — ${clean(payload.name)}`;

  return {
    kind: payload.serviceType,
    subject,
    replyTo: clean(payload.email),
    heading,
    details,
    text: renderText(heading, details),
    html: renderHtml(heading, details, receivedAt.toUTCString())
  };
}

/* ==========================================================================
   5. Delivery
   --------------------------------------------------------------------------
   Requests leave the site in one of two ways:

     1. `resend` — emailed to the Innovation inbox through Resend's HTTP API.
     2. `file`   — appended to data/submissions/YYYY-MM.ndjson as JSON Lines.

   In `auto` mode email is used when Resend is configured and the local store
   otherwise, so a freshly cloned copy is fully functional before email has
   been set up and nothing a visitor sends is ever silently lost.
   ========================================================================== */

function resendConfigured() {
  return Boolean(
    config.resendApiKey &&
      config.resendFromEmail &&
      isEmailAddress(config.resendFromEmail) &&
      isEmailAddress(config.innovationEmail)
  );
}

async function sendWithResend(message, to = config.innovationEmail, timeoutMs = 12_000) {
  let response;
  try {
    // RESUMD_API_URL is only for tests pointing at a stand-in; it is not
    // documented configuration and defaults to the real endpoint.
    response = await fetch(config.resendApiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: config.resendFromEmail,
        to: [to],
        subject: message.subject,
        text: message.text,
        html: message.html,
        ...(message.replyTo ? { reply_to: message.replyTo } : {})
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    console.error("[mail] Resend request failed:", error.message);
    return {
      ok: false,
      status: 502,
      error: "The email service could not be reached. Please try again in a moment."
    };
  }

  if (!response.ok) {
    const providerMessage = await response.text().catch(() => "");
    console.error(`[mail] Resend returned ${response.status}: ${providerMessage.slice(0, 500)}`);
    return {
      ok: false,
      status: 502,
      error: "Email delivery failed. Please try again, or contact the ICT Center directly."
    };
  }

  return { ok: true, channel: "email" };
}

function emailjsConfigured() {
  return Boolean(
    config.emailjsServiceId &&
      config.emailjsTemplateId &&
      (config.emailjsPrivateKey || config.emailjsPublicKey)
  );
}

/**
 * Send one email through EmailJS.
 *
 * EmailJS sends a *template*, not a rendered message: the template lives in
 * their dashboard and receives the variables below. So the wording of every
 * email the Center sends is editable without touching this code, which is what
 * the Center asked for.
 *
 * Everything a template might reasonably want is passed: to/subject/message
 * plus the structured fields, so a template can lay the meeting out as a table
 * or as prose without the server changing.
 */
async function sendWithEmailJs(message, to = config.innovationEmail, timeoutMs = 15_000) {
  if (!emailjsConfigured()) {
    return {
      ok: false,
      status: 503,
      error: "Email is not configured yet. Please contact the ICT Center directly."
    };
  }

  const templateParams = {
    // The three every EmailJS template needs.
    to_email: to,
    to_name: "",
    subject: message.subject,
    message: message.text,
    // Useful for a designed template.
    heading: message.heading || "",
    reply_to: message.replyTo || config.innovationEmail,
    from_name: "ICT Innovation Center",
    // A plain list of the detail rows, and each one by name.
    details_text: (message.details || []).map(([label, value]) => `${label}: ${value}`).join("\n"),
    details_html: (message.details || [])
      .map(([label, value]) => `<tr><td style="padding-right:14px;color:#555;">${escapeHtml(String(label))}</td><td>${escapeHtml(String(value))}</td></tr>`)
      .join(""),
    ...(message.variables || {})
  };

  let response;
  try {
    response = await fetch(`${config.emailjsApiUrl}/email/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service_id: config.emailjsServiceId,
        template_id: config.emailjsTemplateId,
        user_id: config.emailjsPublicKey,
        // The private key authorises server-side sending so it does not need
        // to be exposed in a browser.
        ...(config.emailjsPrivateKey ? { accessToken: config.emailjsPrivateKey } : {}),
        template_params: templateParams
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      status: timedOut ? 504 : 502,
      error: timedOut
        ? "EmailJS did not answer in time."
        : `Could not reach EmailJS: ${error.message}`
    };
  }

  if (response.ok) return { ok: true, channel: "email", to };

  const body = await response.text().catch(() => "");
  // EmailJS answers with a short plain-text reason; those words are the most
  // useful thing to show an operator, so they are passed through.
  return {
    ok: false,
    status: response.status,
    error: `EmailJS refused the message (${response.status})${body ? `: ${body.slice(0, 300)}` : "."}`
  };
}

function storeLocally(message, payload, to = config.innovationEmail, date = new Date()) {
  const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
  const filePath = path.join(config.dataDir, "submissions", `${month}.ndjson`);

  const record = {
    id: nodeCrypto.randomUUID(),
    receivedAt: date.toISOString(),
    kind: message.kind,
    to,
    subject: message.subject,
    replyTo: message.replyTo || null,
    details: Object.fromEntries(message.details),
    text: message.text,
    payload
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  console.log(`[mail] Stored ${record.kind} request ${record.id} in ${path.relative(ROOT, filePath)}`);

  return { ok: true, channel: "file", id: record.id };
}

/**
 * Deliver one message. `to` defaults to the Innovation inbox; pass a student
 * address to send them a notification or update.
 */
async function deliver(message, payload, to = config.innovationEmail) {
  if (config.emailMode === "file") return storeLocally(message, payload, to);

  // EmailJS first when it is set up: the Center edits the wording in EmailJS's
  // dashboard, so it is the one they can maintain themselves.
  if (emailjsConfigured() && config.emailMode !== "resend") {
    const result = await sendWithEmailJs(message, to);
    if (result.ok) return result;
    if (config.emailMode === "emailjs") return result;
    if (config.isProduction) return result;
    console.warn(`[mail] EmailJS failed (${result.error}); trying the next channel.`);
  }

  if (config.emailMode === "emailjs") {
    return {
      ok: false,
      status: 503,
      error: "EmailJS is not configured. Set EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID and EMAILJS_PUBLIC_KEY in .env."
    };
  }

  if (config.emailMode === "resend") {
    if (!resendConfigured()) {
      return {
        ok: false,
        status: 503,
        error: "Email is not configured yet. Please contact the ICT Center directly."
      };
    }
    return sendWithResend(message, to);
  }

  // auto
  if (resendConfigured()) {
    const result = await sendWithResend(message, to);
    if (result.ok || config.isProduction) return result;
    console.warn("[mail] Falling back to the local submission store.");
    return storeLocally(message, payload, to);
  }

  return storeLocally(message, payload, to);
}

function deliveryLabel() {
  if (config.emailMode === "file") return "local";
  if (config.emailMode === "resend") return "email";
  return resendConfigured() ? "email" : "local";
}

/**
 * Await one delivery and describe it truthfully.
 *
 *   channel: "email" — Resend accepted the message and it is on its way.
 *   channel: "file"  — no key is configured, so it was written to
 *                      data/submissions/ instead. The caller must say that
 *                      rather than telling the person they were emailed.
 */
async function deliverAndDescribe(message, payload, to = config.innovationEmail) {
  try {
    const result = await deliver(message, payload, to);
    if (result && result.ok) return { address: to, channel: result.channel };
    return { address: to, channel: null, error: (result && result.error) || "Delivery failed." };
  } catch (error) {
    return { address: to, channel: null, error: error.message };
  }
}

/* ==========================================================================
   6. Rate limiting
   ========================================================================== */

function createLimiter({ windowMs, max }) {
  const hits = new Map();

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  timer.unref();

  return {
    check(key, now = Date.now()) {
      const entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        hits.set(key, { count: 1, resetAt: now + windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
      }
      entry.count += 1;
      if (entry.count > max) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
        };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    }
  };
}

const rateLimiter = createLimiter(config.rateLimit);
const lookupLimiter = createLimiter(config.lookupRateLimit);

/* ==========================================================================
   7. Portal service desk
   --------------------------------------------------------------------------
   The student-portal workflow lives here:

     1. Identify  — the student enters a registration number and full name.
                    The name is matched against the name on record for that
                    number; a mismatch is reported, not silently accepted.
     2. Confirm   — the details the university holds (department, gender,
                    phone, email, level) are shown for the student to confirm.
     3. Issue     — the student picks an issue. Some issues carry a fee, and
                    some require the student to come to the ICT Center.
     4. Payment   — when a fee applies: pay by card on a hosted checkout, or
                    transfer to the Center's account and upload the receipt.
     5. Describe  — the student explains the problem and submits.
     6. Dispatch  — the desk gets an email plus a live notification on the
                    staff dashboard (?page=staff). Staff resolve the ticket,
                    which emails the student automatically.

   STUDENT RECORDS
   ---------------
   Every lookup reads from one store: STUDENT_RECORDS_FILE (a JSON export)
   when set, otherwise the SAMPLE_STUDENT_TABLE below (48 invented records).
   The sample table is NOT the university register — it exists so the portal
   can be exercised before an export exists, and the banner, the API and the
   portal page all say so. Connect the real export with:

     STUDENT_RECORDS_FILE=/path/to/students.json

   While the sample table is in use the server publishes it at
   /api/portal/students, which powers the sample-records panel on the portal
   page, and switches that off automatically once a real export is connected
   or NODE_ENV=production.

   CARD PAYMENTS
   -------------
   Card numbers are never collected, transmitted or stored by this server. The
   `card` option redirects to OPay's hosted cashier, which holds the card
   details; we keep only a reference and re-read the payment status from OPay
   before marking anything paid. When OPAY_* keys are absent the card option
   returns 503 with `onsite: true` and the portal offers the ICT Center
   counter instead — it never fakes a payment.

   PAYMENT_MODE=onsite turns card payments off on purpose; the student is told
   to pay at the Center and upload the receipt.
   ========================================================================== */

/* -------------------------------------------------------------------------- */
/* Sample student records                                                     */
/* -------------------------------------------------------------------------- */

/**
 * SAMPLE records, not the university register. They exist so the portal can be
 * exercised end to end before a real export is available. When
 * STUDENT_RECORDS_FILE points at the real export these are not loaded at all,
 * and `studentRecordsAreSample` turns false everywhere (banner, API, portal).
 *
 * One row per student:
 *
 *   [registration number, full name, department, faculty, programme,
 *    gender, phone, email, level]
 *
 * Keep the rows alphabetical by surname within each department group; the
 * portal lists them in this order. Replace the whole table with the real UNN
 * export by setting STUDENT_RECORDS_FILE (a JSON array of objects with the
 * same fields) — no code change is needed.
 */
const SAMPLE_STUDENT_TABLE = [
  // Computer Science
  ["2021/240001", "Peace Chidinma Okafor", "Computer Science", "Physical Sciences", "B.Sc. Computer Science", "Female", "+234 803 123 4567", "peace.okafor@unn.edu.ng", "400 Level"],
  ["2021/243755", "Daniel Ifeanyi Nwafor", "Computer Science", "Physical Sciences", "B.Sc. Computer Science", "Male", "+234 812 334 9908", "daniel.nwafor@unn.edu.ng", "400 Level"],
  ["2022/246775", "Chukwudi Kingsley Anyanwu", "Software Engineering", "Physical Sciences", "B.Sc. Software Engineering", "Male", "+234 704 887 2213", "chukwudi.anyanwu@unn.edu.ng", "300 Level"],
  ["2020/245019", "Adewale Kunle Ojo", "Architecture", "Environmental Studies", "B.Sc. Architecture", "Male", "+234 805 776 1120", "adewale.ojo@unn.edu.ng", "500 Level"],

  // Engineering
  ["2020/241882", "Emeka Daniel Nwosu", "Mechanical Engineering", "Engineering", "B.Eng. Mechanical Engineering", "Male", "+234 806 765 4321", "emeka.nwosu@unn.edu.ng", "500 Level"],
  ["2022/247122", "Musa Danjuma Bala", "Mechanical Engineering", "Engineering", "B.Eng. Mechanical Engineering", "Male", "+234 809 664 8891", "musa.bala@unn.edu.ng", "300 Level"],
  ["2022/241377", "Kelechi Samuel Obi", "Electrical Engineering", "Engineering", "B.Eng. Electrical Engineering", "Male", "+234 809 556 2210", "kelechi.obi@unn.edu.ng", "300 Level"],
  ["2021/241208", "Peter Ifeanyi Alozie", "Electronic Engineering", "Engineering", "B.Eng. Electronic Engineering", "Male", "+234 807 556 4412", "peter.alozie@unn.edu.ng", "400 Level"],
  ["2019/240116", "Obinna Godwin Aneke", "Civil Engineering", "Engineering", "B.Eng. Civil Engineering", "Male", "+234 815 220 7731", "obinna.aneke@unn.edu.ng", "600 Level"],
  ["2019/237210", "Ifeanyi Chukwuemeka Nnamdi", "Metallurgical and Materials Engineering", "Engineering", "B.Eng. Metallurgical Engineering", "Male", "+234 810 334 5521", "ifeanyi.nnamdi@unn.edu.ng", "600 Level"],
  ["2019/245233", "Mustapha Aliyu Bello", "Chemical Engineering", "Engineering", "B.Eng. Chemical Engineering", "Male", "+234 810 887 6654", "mustapha.bello@unn.edu.ng", "600 Level"],

  // Social Sciences
  ["2022/243105", "Aisha Bello", "Mass Communication", "Social Sciences", "B.A. Mass Communication", "Female", "+234 703 998 8776", "aisha.bello@unn.edu.ng", "300 Level"],
  ["2021/239994", "Ezinne Favour Ude", "Mass Communication", "Social Sciences", "B.A. Mass Communication", "Female", "+234 812 445 6678", "ezinne.ude@unn.edu.ng", "400 Level"],
  ["2019/238744", "Chinedu Paul Eze", "Economics", "Social Sciences", "B.Sc. Economics", "Male", "+234 812 345 6789", "chinedu.eze@unn.edu.ng", "600 Level"],
  ["2022/245230", "Ibrahim Musa Sule", "Political Science", "Social Sciences", "B.Sc. Political Science", "Male", "+234 813 667 2288", "ibrahim.sule@unn.edu.ng", "300 Level"],
  ["2021/244487", "Hauwa Adamu Bello", "Sociology and Anthropology", "Social Sciences", "B.Sc. Sociology", "Female", "+234 704 552 7788", "hauwa.bello@unn.edu.ng", "400 Level"],
  ["2020/238213", "Ada Chiamaka Obiora", "Psychology", "Social Sciences", "B.Sc. Psychology", "Female", "+234 703 556 2201", "ada.obiora@unn.edu.ng", "500 Level"],
  ["2021/247994", "Precious Adaeze Nnaji", "Public Administration", "Social Sciences", "B.Sc. Public Administration", "Female", "+234 902 776 1123", "precious.nnaji@unn.edu.ng", "400 Level"],
  ["2022/250388", "Nasiru Umar Faruk", "Geography", "Social Sciences", "B.Sc. Geography", "Male", "+234 809 778 4456", "nasiru.faruk@unn.edu.ng", "300 Level"],

  // Business Administration
  ["2021/242967", "Tunde Olawale Adebayo", "Accounting", "Business Administration", "B.Sc. Accounting", "Male", "+234 814 455 6677", "tunde.adebayo@unn.edu.ng", "400 Level"],
  ["2019/239677", "Bolanle Folake Ajayi", "Business Administration", "Business Administration", "B.Sc. Business Administration", "Female", "+234 802 887 3310", "bolanle.ajayi@unn.edu.ng", "600 Level"],
  ["2019/241558", "Oluwaseun Tobi Akinyemi", "Banking and Finance", "Business Administration", "B.Sc. Banking and Finance", "Male", "+234 803 112 5544", "oluwaseun.akinyemi@unn.edu.ng", "600 Level"],
  ["2023/247560", "Rukayat Omolara Yusuf", "Marketing", "Business Administration", "B.Sc. Marketing", "Female", "+234 905 112 4478", "rukayat.yusuf@unn.edu.ng", "200 Level"],
  ["2019/246048", "Chioma Faith Ibe", "Insurance", "Business Administration", "B.Sc. Insurance", "Female", "+234 803 556 3321", "chioma.ibe@unn.edu.ng", "600 Level"],

  // Health Sciences
  ["2023/245610", "Fatima Sani Ibrahim", "Medicine and Surgery", "Health Sciences", "MBBS", "Female", "+234 905 123 4567", "fatima.ibrahim@unn.edu.ng", "200 Level"],
  ["2023/251142", "Amina Binta Suleiman", "Medicine and Surgery", "Health Sciences", "MBBS", "Female", "+234 903 667 2214", "amina.suleiman@unn.edu.ng", "200 Level"],
  ["2023/243888", "Halima Abubakar Isa", "Nursing", "Health Sciences", "B.NSc. Nursing", "Female", "+234 903 445 6677", "halima.isa@unn.edu.ng", "200 Level"],
  ["2023/248407", "Yusuf Kabir Sadiq", "Medical Laboratory Science", "Health Sciences", "B.MLS", "Male", "+234 905 778 9902", "yusuf.sadiq@unn.edu.ng", "200 Level"],

  // Biological Sciences
  ["2021/238855", "Blessing Ifeoma Okonkwo", "Microbiology", "Biological Sciences", "B.Sc. Microbiology", "Female", "+234 803 991 4477", "blessing.okonkwo@unn.edu.ng", "400 Level"],
  ["2020/243761", "Amaka Grace Nwankwo", "Biochemistry", "Biological Sciences", "B.Sc. Biochemistry", "Female", "+234 807 445 9912", "amaka.nwankwo@unn.edu.ng", "500 Level"],
  ["2022/240789", "Nneka Joy Ezeani", "Zoology and Environmental Biology", "Biological Sciences", "B.Sc. Zoology", "Female", "+234 806 889 3322", "nneka.ezeani@unn.edu.ng", "300 Level"],

  // Physical Sciences
  ["2023/246058", "Segun Ayodele Ogunleye", "Statistics", "Physical Sciences", "B.Sc. Statistics", "Male", "+234 902 118 3366", "segun.ogunleye@unn.edu.ng", "200 Level"],
  ["2020/244330", "Ahmed Sani Garba", "Physics and Astronomy", "Physical Sciences", "B.Sc. Physics", "Male", "+234 815 667 1109", "ahmed.garba@unn.edu.ng", "500 Level"],
  ["2019/243447", "Amina Hauwa Lawal", "Chemistry", "Physical Sciences", "B.Sc. Chemistry", "Female", "+234 810 223 9987", "amina.lawal@unn.edu.ng", "600 Level"],
  ["2021/245882", "David Chinedu Ilo", "Geology", "Physical Sciences", "B.Sc. Geology", "Male", "+234 803 778 9934", "david.ilo@unn.edu.ng", "400 Level"],
  ["2023/250301", "Chidera Franklin Eze", "Surveying and Geoinformatics", "Environmental Studies", "B.Sc. Surveying", "Male", "+234 815 334 7790", "chidera.eze@unn.edu.ng", "200 Level"],
  ["2020/241073", "Kayode Emmanuel Ilesanmi", "Estate Management", "Environmental Studies", "B.Sc. Estate Management", "Male", "+234 806 445 7781", "kayode.ilesanmi@unn.edu.ng", "500 Level"],

  // Law
  ["2020/239508", "Ngozi Adaobi Umeh", "Law", "Law", "LL.B.", "Female", "+234 802 774 1123", "ngozi.umeh@unn.edu.ng", "500 Level"],
  ["2023/249015", "Grace Onyinye Mba", "Law", "Law", "LL.B.", "Female", "+234 902 334 7781", "grace.mba@unn.edu.ng", "200 Level"],

  // Pharmaceutical and Veterinary Sciences
  ["2023/244902", "Zainab Yusuf Mohammed", "Pharmacy", "Pharmaceutical Sciences", "Pharm.D.", "Female", "+234 706 334 8890", "zainab.mohammed@unn.edu.ng", "200 Level"],
  ["2020/240921", "Tobenna Charles Uche", "Veterinary Medicine", "Veterinary Medicine", "D.V.M.", "Male", "+234 812 990 3345", "tobenna.uche@unn.edu.ng", "500 Level"],

  // Arts
  ["2022/242664", "Chinaza Precious Okafor", "English and Literary Studies", "Arts", "B.A. English", "Female", "+234 806 220 3344", "chinaza.okafor@unn.edu.ng", "300 Level"],
  ["2020/246608", "Mariam Yetunde Balogun", "Theatre and Film Studies", "Arts", "B.A. Theatre Arts", "Female", "+234 703 887 4456", "mariam.balogun@unn.edu.ng", "500 Level"],
  ["2022/248617", "Ijeoma Blessing Okoro", "Philosophy", "Arts", "B.A. Philosophy", "Female", "+234 704 112 3399", "ijeoma.okoro@unn.edu.ng", "300 Level"],
  ["2020/247991", "Yetunde Ayo Salami", "Music", "Arts", "B.A. Music", "Female", "+234 815 990 2244", "yetunde.salami@unn.edu.ng", "500 Level"],

  // Education and Agriculture
  ["2021/246301", "Uchenna Vincent Okeke", "Computer Education", "Education", "B.Sc. Ed. Computer Science", "Male", "+234 811 223 4456", "uchenna.okeke@unn.edu.ng", "400 Level"],
  ["2019/244015", "Esther Ngozi Ali", "Library and Information Science", "Education", "B.LIS", "Female", "+234 806 334 8876", "esther.ali@unn.edu.ng", "600 Level"],
  ["2022/243390", "Samuel Osita Ngwu", "Agricultural Economics", "Agriculture", "B.Sc. Agricultural Economics", "Male", "+234 809 445 1123", "samuel.ngwu@unn.edu.ng", "300 Level"]
];

const SAMPLE_STUDENT_RECORDS = SAMPLE_STUDENT_TABLE.map(
  ([registrationNumber, fullName, department, faculty, programme, gender, phone, email, level]) => ({
    registrationNumber,
    fullName,
    department,
    faculty,
    programme,
    gender,
    phone,
    email,
    level
  })
);

/* -------------------------------------------------------------------------- */
/* Portal issue catalogue                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Every issue a student can raise from the portal, in the order they appear.
 * `fee` is in naira. Whether the student must visit the ICT Center is NOT a
 * property of the issue: staff decide that per ticket, after reading it, and
 * say so in the email they send (see /api/staff/tickets/:id/respond). Labels
 * mirror PORTAL_ISSUE_TYPES so the contact form and the stepper agree.
 */
const PORTAL_ISSUES = [
  {
    id: "access",
    label: "Cannot log in or access my account",
    summary: "Password resets and locked accounts.",
    fee: 0
  },
  {
    id: "profile",
    label: "Student profile",
    summary: "Names, date of birth, passport photo and other profile data.",
    fee: 0
  },
  {
    id: "email",
    label: "Change of email address",
    summary: "Move your portal account to a new email address.",
    fee: 2000
  },
  {
    id: "level",
    label: "Upgrade of level",
    summary: "Promote your portal record to the next level of study.",
    fee: 0
  },
  {
    id: "add-course",
    label: "Adding of course",
    summary: "Register an additional course for the semester.",
    fee: 2000
  },
  {
    id: "drop-course",
    label: "Dropping of course",
    summary: "Remove a registered course from the semester.",
    fee: 2000
  },
  {
    id: "extra-unit",
    label: "Extra unit (Final Year)",
    summary: "Extra units carried over from an earlier session.",
    fee: 5000
  },
  {
    id: "late-registration",
    label: "Late course registration",
    summary: "Registration after the portal window has closed.",
    fee: 10000
  }
];

const issuesById = new Map(PORTAL_ISSUES.map((issue) => [issue.id, issue]));

function normalizeRegistrationNumber(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/^UNN[/\s-]*/, "")
    .replace(/\s+/g, "")
    .replace(/-/g, "/");
}

function loadStudentRecords() {
  const records = new Map();

  const add = (record) => {
    if (!record || typeof record !== "object") return;
    const key = normalizeRegistrationNumber(record.registrationNumber);
    if (!key || typeof record.fullName !== "string") return;
    records.set(key, {
      registrationNumber: String(record.registrationNumber).trim(),
      fullName: record.fullName.trim(),
      department: String(record.department || "").trim(),
      faculty: String(record.faculty || "").trim(),
      programme: String(record.programme || "").trim(),
      gender: String(record.gender || "").trim(),
      phone: String(record.phone || "").trim(),
      email: String(record.email || "").trim(),
      level: String(record.level || "").trim()
    });
  };

  if (config.studentRecordsFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(config.studentRecordsFile), "utf8"));
      const list = Array.isArray(parsed) ? parsed : parsed.students;
      if (!Array.isArray(list)) throw new Error("expected a JSON array of student records");
      list.forEach(add);
      console.log(`[portal] Loaded ${records.size} student record(s) from ${config.studentRecordsFile}`);
      return { records, source: config.studentRecordsFile, sample: false };
    } catch (error) {
      console.error(`[portal] Could not read STUDENT_RECORDS_FILE: ${error.message}`);
      console.error("[portal] Falling back to the built-in SAMPLE records — set STUDENT_RECORDS_FILE to the real export.");
    }
  }

  SAMPLE_STUDENT_RECORDS.forEach(add);
  return { records, source: "Built-in sample roster (not the university register)", sample: true };
}

const studentDirectory = loadStudentRecords();
const studentRecords = studentDirectory.records;
const studentRecordsAreSample = studentDirectory.sample;

/** The fields of a student record that the browser is allowed to see. */
function publicStudent(student) {
  return {
    registrationNumber: student.registrationNumber,
    fullName: student.fullName,
    department: student.department,
    faculty: student.faculty,
    programme: student.programme,
    gender: student.gender,
    phone: student.phone,
    email: student.email,
    level: student.level
  };
}

/* --- Name matching -------------------------------------------------------- */

function nameTokens(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z\s']/g, " ")
    .replace(/'/g, "")
    .split(/\s+/)
    .filter(Boolean);
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

function nameSimilarity(a, b) {
  const longest = Math.max(a.length, b.length);
  return longest === 0 ? 1 : 1 - levenshtein(a, b) / longest;
}

/**
 * Compare the name a visitor typed with the name on record. Order is ignored
 * (surname first is common), middle names are optional, and small spelling
 * differences are tolerated. Anything beyond that is a mismatch.
 */
function namesMatch(entered, onRecord) {
  const typed = nameTokens(entered);
  const record = nameTokens(onRecord);
  if (typed.length < 2 || record.length < 2) return false;

  const sortedTyped = [...typed].sort().join(" ");
  const sortedRecord = [...record].sort().join(" ");
  if (sortedTyped === sortedRecord) return true;

  // Middle names present on one side only.
  const [shorter, longer] = typed.length <= record.length ? [typed, record] : [record, typed];
  if (shorter.length >= 2 && shorter.every((token) => longer.includes(token))) return true;

  return nameSimilarity(sortedTyped, sortedRecord) >= 0.86;
}

/* --- Persistent stores ---------------------------------------------------- */

const portalDir = path.join(config.dataDir, "portal");
const paymentsFile = path.join(portalDir, "payments.ndjson");
const ticketsFile = path.join(portalDir, "tickets.ndjson");
const receiptsDir = path.join(portalDir, "receipts");

function readJsonLines(filePath) {
  try {
    return fs
      .readFileSync(filePath, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function appendJsonLine(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

const payments = new Map();
for (const payment of readJsonLines(paymentsFile)) {
  if (payment && typeof payment.reference === "string") payments.set(payment.reference, payment);
}

// The ticket log is append-only: resolving writes a fresh copy of the record.
// Collapse it by id on load so each ticket appears once, in its latest state.
const tickets = [];
{
  const latestById = new Map();
  for (const ticket of readJsonLines(ticketsFile)) {
    if (ticket && typeof ticket.id === "string") latestById.set(ticket.id, ticket);
  }
  tickets.push(...latestById.values());
}

let ticketSequence = tickets.reduce((highest, ticket) => {
  const match = typeof ticket.id === "string" ? ticket.id.match(/(\d+)$/) : null;
  return match ? Math.max(highest, Number(match[1])) : highest;
}, 0);

/**
 * Mirror a record into the database.
 *
 * Every persist* function below calls this. With a database configured the
 * record is written to Postgres and the local JSONL file is skipped entirely,
 * so there is one source of truth. With no database the site keeps writing to
 * data/ exactly as before — the banner says which is happening.
 *
 * Writes are fire-and-forget by design: a visitor's request must not fail
 * because the database blinked. A failure is logged loudly instead of being
 * swallowed, and the record is still in memory for this process.
 */
function mirrorToDatabase({ id, kind, desk, status = "new", payload = {}, note = "" }) {
  if (!db.dbEnabled() || !id) return;
  db.saveRequest({ id, kind, desk, status, payload, note })
    .then(() => {
      if (process.env.LOG_DB_WRITES === "1") console.log(`[db] wrote ${kind} ${id}`);
    })
    .catch((error) => {
      console.error(`[db] Could not save ${kind} ${id}:`, error.message);
    });
}

function persistPayment(payment) {
  payments.set(payment.reference, payment);
  appendJsonLine(paymentsFile, payment);
  return payment;
}

function persistTicket(ticket) {
  const index = tickets.findIndex((entry) => entry.id === ticket.id);
  if (index >= 0) tickets[index] = ticket;
  else tickets.push(ticket);

  if (db.dbEnabled()) {
    mirrorToDatabase({
      id: ticket.id,
      kind: "portal-ticket",
      desk: "portal",
      // The desk records its decision in `outcome` ("resolved" or "visit");
      // `status` stays "open" for the whole life of a ticket.
      status:
        ticket.outcome === "resolved" || ticket.status === "resolved"
          ? "closed"
          : ticket.outcome === "visit" || (ticket.messages && ticket.messages.length)
            ? "in-progress"
            : "new",
      payload: {
        student: ticket.student,
        issueId: ticket.issue && ticket.issue.id,
        issueLabel: ticket.issue && ticket.issue.label,
        fee: ticket.issue && ticket.issue.fee,
        payment: ticket.payment || null,
        paymentStatus: ticket.paymentStatus,
        description: ticket.description,
        outcome: ticket.outcome || null,
        messages: ticket.messages || []
      },
      note: ticket.note || ""
    });
  } else {
    appendJsonLine(ticketsFile, ticket);
  }
  return ticket;
}

function nextTicketId() {
  ticketSequence += 1;
  return `ICT-P-${new Date().getFullYear()}-${String(ticketSequence).padStart(4, "0")}`;
}

function newPaymentReference() {
  const stamp = Date.now().toString(36).toUpperCase();
  const random = nodeCrypto.randomBytes(3).toString("hex").toUpperCase();
  return `ICT-${stamp}-${random}`;
}

/** A Retrieval Reference, derived from the payment reference and quoted
 *  alongside onsite payments so finance can match it to a receipt. */
function retrievalReference(reference) {
  const digest = nodeCrypto.createHash("sha256").update(`rrr:${reference}`).digest();
  const value = digest.readUIntBE(0, 6) % 900000000000;
  return String(value + 100000000000);
}

function formatNaira(amount) {
  return `₦${Number(amount || 0).toLocaleString("en-NG")}`;
}

function publicIssue(issue) {
  return {
    id: issue.id,
    label: issue.label,
    summary: issue.summary,
    fee: issue.fee,
    feeLabel: issue.fee > 0 ? formatNaira(issue.fee) : "Free",
    requiresPayment: issue.fee > 0
  };
}

/* --- Student lookup ------------------------------------------------------- */

function findStudent(registrationNumber, name) {
  const key = normalizeRegistrationNumber(registrationNumber);
  if (!key) return { status: "missing" };

  const record = studentRecords.get(key);
  if (!record) return { status: "not-found" };

  if (!namesMatch(name, record.fullName)) return { status: "mismatch", student: record };
  return { status: "ok", student: record };
}

/* --- Payments ------------------------------------------------------------- */

/*
 * --- OPay -----------------------------------------------------------------
 * Card payments are collected on OPay's own hosted page. This server never
 * sees a card number, CVV or expiry: it asks OPay for a checkout URL, sends
 * the student there, and then asks OPay whether the money arrived.
 *
 * Two keys, two jobs:
 *   - the PUBLIC key is the Bearer token on cashier/create;
 *   - the PRIVATE key signs every other call with HMAC-SHA512 over the exact
 *     JSON body, sent as `Authorization: Bearer <signature>`.
 *
 * OPAY_BASE_URL defaults to the sandbox. Switch it to
 * https://liveapi.opaycheckout.com only when the Center is ready to take real
 * money, and set OPAY_MERCHANT_ID / OPAY_PUBLIC_KEY / OPAY_PRIVATE_KEY.
 */

const OPAY_COUNTRY = "NG";

function opayConfigured() {
  return Boolean(config.opayMerchantId && config.opayPublicKey && config.opayPrivateKey);
}

/** True when the site can take a card payment at all. */
function paymentConfigured() {
  return opayConfigured();
}

function opayStatus() {
  return {
    provider: "opay",
    configured: opayConfigured(),
    sandbox: /testapi|sandbox|localhost|127\.0\.0\.1/i.test(config.opayBaseUrl),
    reason: opayConfigured()
      ? ""
      : demoPaymentsEnabled()
        ? "No OPAY keys are configured, so the card option runs its demonstration checkout — no money moves."
        : "Card payments are switched off (PAYMENT_MODE=onsite). Students pay at the Center."
  };
}

/**
 * True when the portal should offer its demonstration checkout.
 *
 * This is deliberately the *only* way a payment can be faked, and it is
 * narrow: card payments selected, no OPay keys, and not switched off with
 * PAYMENT_MODE=onsite. Everything it produces is labelled `demo` in the
 * payment record, so a demo payment can never be mistaken for a real one in
 * the data either.
 */
function demoPaymentsEnabled() {
  return config.paymentMode !== "onsite" && !opayConfigured();
}

/** HMAC-SHA512 of the JSON body, signed with the merchant private key. */
function opaySignature(body) {
  return nodeCrypto.createHmac("sha512", config.opayPrivateKey).update(body).digest("hex");
}

/** A plain sentence for an OPay error code. */
function opayErrorMessage(status, body) {
  const code = body && (body.code || (body.data && body.data.code));
  const message = body && (body.message || (body.data && body.data.message));
  const table = {
    "02000": "OPay rejected the keys. Check the merchant ID, public key and private key.",
    "02001": "OPay rejected the request parameters.",
    "02002": "This OPay merchant account is not enabled for checkout.",
    "02007": "The OPay merchant account is not available.",
    "50003": "OPay is temporarily unavailable. Try again in a moment."
  };
  if (code && table[code]) return table[code];
  if (status === 401 || status === 403) return table["02000"];
  if (message) return `OPay said: ${message}${code ? ` (code ${code})` : ""}`;
  return `OPay returned HTTP ${status}.`;
}

/**
 * Ask OPay for a hosted checkout URL for this payment.
 * Returns the cashier URL the browser should be sent to.
 */
async function createOpayCheckout(payment, origin) {
  const body = JSON.stringify({
    reference: payment.reference,
    country: OPAY_COUNTRY,
    amount: { currency: "NGN", total: Math.round(payment.amount * 100) }, // minor units
    returnUrl: `${origin}/?page=portal&payment=${encodeURIComponent(payment.reference)}`,
    callbackUrl: `${origin}/api/payments/opay/callback`,
    cancelUrl: `${origin}/?page=portal&payment=${encodeURIComponent(payment.reference)}&cancelled=1`,
    expireAt: 30,
    product: {
      name: `ICT Center — ${payment.issueLabel}`,
      description: `${payment.issueLabel} · ${payment.registrationNumber} · ${payment.student.fullName}`,
      reference: payment.issueId
    },
    userInfo: {
      userId: payment.registrationNumber,
      userName: payment.student.fullName,
      userMobile: payment.student.phone || undefined,
      userEmail: payment.student.email
    }
  });

  const response = await fetch(`${config.opayBaseUrl}/api/v1/international/cashier/create`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.opayPublicKey}`,
      MerchantId: config.opayMerchantId,
      "Content-Type": "application/json"
    },
    body,
    signal: AbortSignal.timeout(15000)
  });

  const payload = await response.json().catch(() => ({}));
  const cashierUrl = payload && payload.data && payload.data.cashierUrl;
  if (!response.ok || !cashierUrl) {
    throw new Error(opayErrorMessage(response.status, payload));
  }
  payment.opayOrderNo = (payload.data && payload.data.orderNo) || "";
  return cashierUrl;
}

/** Ask OPay directly whether this payment succeeded. */
async function verifyOpayPayment(payment) {
  const body = JSON.stringify({
    reference: payment.reference,
    country: OPAY_COUNTRY
  });

  const response = await fetch(`${config.opayBaseUrl}/api/v1/international/cashier/status`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${opaySignature(body)}`,
      MerchantId: config.opayMerchantId,
      "Content-Type": "application/json"
    },
    body,
    signal: AbortSignal.timeout(12000)
  });

  const payload = await response.json().catch(() => ({}));
  const status = payload && payload.data && payload.data.status;
  return String(status || "").toUpperCase() === "SUCCESS";
}

/**
 * OPay's callback carries a `sha512` over the payload signed with the private
 * key. A callback that does not match is never trusted — the status query is
 * the authority, and this is only a fast path to it.
 */
/**
 * Verify an OPay webhook.
 *
 * OPay posts `{ payload: { …, status, sha512 }, type: "transaction-status" }`.
 * `sha512` is the HMAC-SHA512 of the payload object (minus the signature)
 * signed with the private key. Key order in the signed string is not
 * documented precisely, so both the received order and a sorted order are
 * tried — a wrong guess only ever fails closed, and the caller re-reads the
 * real status from OPay before marking anything paid.
 */
function opayCallbackSignatureValid(body) {
  if (!config.opayPrivateKey || !body || typeof body !== "object") return false;
  const signed = body.payload && typeof body.payload === "object" ? body.payload : body;
  const provided = String(signed.sha512 || "").toLowerCase();
  if (!/^[a-f0-9]{128}$/.test(provided)) return false;

  const copy = { ...signed };
  delete copy.sha512;

  const candidates = [
    JSON.stringify(copy),
    JSON.stringify(copy, Object.keys(copy).sort())
  ];

  let ok = false;
  for (const canonical of candidates) {
    const expected = opaySignature(canonical).toLowerCase();
    if (
      expected.length === provided.length &&
      nodeCrypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))
    ) {
      ok = true;
    }
  }
  return ok;
}

/**
 * The origin the browser used, so OPay is told to send the student back to
 * this exact host (and the webhook to this exact host) — including when the
 * site sits behind a proxy that rewrites the protocol.
 */
function siteOrigin(request) {
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const proto = forwardedProto || (request.socket && request.socket.encrypted ? "https" : "http");
  const host = requestHostname(request) || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

async function createPayment({ student, issue, method, origin }) {
  const payment = {
    reference: newPaymentReference(),
    amount: issue.fee,
    currency: "NGN",
    method,
    status: method === "transfer" ? "awaiting-transfer" : "pending",
    provider: config.paymentMode,
    registrationNumber: student.registrationNumber,
    student: {
      fullName: student.fullName,
      email: student.email,
      phone: student.phone,
      department: student.department
    },
    issueId: issue.id,
    issueLabel: issue.label,
    createdAt: new Date().toISOString(),
    paidAt: null
  };

  if (method === "transfer") {
    payment.rrr = retrievalReference(payment.reference);
    persistPayment(payment);
    return { payment, account: config.transferAccount };
  }

  if (!paymentConfigured()) {
    if (demoPaymentsEnabled()) {
      // Documented demo checkout: the payment exists and is labelled `demo`
      // from the first write, so nothing downstream can read it as real.
      payment.provider = "demo";
      payment.demo = true;
      payment.checkoutUrl = `/pay/${encodeURIComponent(payment.reference)}`;
      persistPayment(payment);
      console.log(`[portal] Demo checkout opened for ${payment.reference} — no money moves`);
      return { payment, account: null };
    }
    // PAYMENT_MODE=onsite: card payments are off on purpose.
    throw Object.assign(new Error(opayStatus().reason), { status: 503, onsite: true });
  }

  payment.provider = "opay";
  payment.checkoutUrl = await createOpayCheckout(payment, origin);

  persistPayment(payment);
  return { payment, account: null };
}

async function confirmPayment(payment, { verifiedBy }) {
  if (payment.status === "paid") return payment;
  payment.status = "paid";
  payment.paidAt = new Date().toISOString();
  payment.verifiedBy = verifiedBy;
  appendJsonLine(paymentsFile, payment);
  return payment;
}

/** Re-check a payment's real status with the configured provider. */
async function refreshPaymentStatus(payment) {
  if (payment.status === "paid" || payment.status === "awaiting-transfer" || payment.status === "receipt-submitted") {
    return payment;
  }

  try {
    if (payment.provider === "opay" && opayConfigured()) {
      if (await verifyOpayPayment(payment)) await confirmPayment(payment, { verifiedBy: "opay" });
    }
  } catch (error) {
    console.error("[portal] Could not refresh payment status:", error.message);
  }
  return payment;
}

/* --- Receipts ------------------------------------------------------------- */

const RECEIPT_TYPES = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "application/pdf": ".pdf"
};

function saveReceipt(ticketId, dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return null;

  const match = dataUrl.match(/^data:([a-z/+-]+);base64,(.+)$/i);
  if (!match) return null;

  const mime = match[1].toLowerCase();
  const extension = RECEIPT_TYPES[mime];
  if (!extension) return null;

  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > config.maxUploadBytes) return null;

  fs.mkdirSync(receiptsDir, { recursive: true });
  const filePath = path.join(receiptsDir, `${ticketId}${extension}`);
  fs.writeFileSync(filePath, buffer, { mode: 0o600 });
  return { filePath, mime, size: buffer.length, extension };
}

/* --- Messages ------------------------------------------------------------- */

function portalTicketMessage(ticket) {
  const details = [
    ["Ticket", ticket.id],
    ["Student", ticket.student.fullName],
    ["Registration number", ticket.student.registrationNumber],
    ["Department", ticket.student.department],
    ["Level", ticket.student.level],
    ["Gender", ticket.student.gender],
    ["Phone number", ticket.student.phone],
    ["Email", ticket.student.email],
    ["Portal issue", ticket.issue.label],
    ["Service fee", ticket.payment ? formatNaira(ticket.payment.amount) : "Free"],
    [
      "Payment status",
      ticket.paymentStatus === "paid"
        ? "Paid"
        : ticket.paymentStatus === "receipt-submitted"
          ? "Transfer receipt uploaded — verify before starting"
          : "Not required"
    ],
    ["Payment reference", ticket.payment ? ticket.payment.reference : "—"],
    ["RRR", ticket.payment && ticket.payment.rrr ? ticket.payment.rrr : "—"],
    ["Problem description", ticket.description],
    ["Submitted", ticket.createdAt]
  ];

  const heading = `New portal request — ${ticket.issue.label}`;
  return {
    kind: "portal-ticket",
    subject: `${ticket.id} — ${ticket.issue.label} — ${ticket.student.fullName}`,
    replyTo: ticket.student.email,
    heading,
    details,
    text: renderText(heading, details),
    html: renderHtml(heading, details, new Date(ticket.createdAt).toUTCString())
  };
}

/* -------------------------------------------------------------------------- */
/* Innovation: meeting bookings                                              */
/* -------------------------------------------------------------------------- */
/*
 * A meeting is booked for one section (facility or outside), one date and one
 * hourly slot. The time ranges are the Center's working hours:
 *
 *   facility 10:00 – 16:00      outside 10:00 – 18:00
 *
 * Only one client can hold a given section + date + time. Bookings live on disk
 * (data/meetings.ndjson) so a refresh, a restart or a busy day never loses one.
 */

/*
 * Meetings run in four-hour blocks, so a slot is a sitting, not an hour:
 *   9am – 1pm   and   10am – 2pm
 * Accepting a booking reserves the room, the Zoom link and the time frame for
 * that date, and two bookings can never hold the same block on the same day.
 */
const MEETING_BLOCKS = {
  facility: {
    id: "facility",
    label: "At an ICT Center facility",
    summary: "Conference room with Zoom link",
    room: "ICT Conference Room",
    slots: ["09:00", "10:00"],
    firstHour: 9,
    lastHour: 13
  },
  outside: {
    id: "outside",
    label: "At my location (outside the Center)",
    summary: "The team comes to you, with a Zoom link",
    room: "Zoom room",
    slots: ["09:00", "10:00"],
    firstHour: 9,
    lastHour: 13
  }
};

const meetingsFile = path.join(config.dataDir, "meetings.ndjson");

const meetings = [];
{
  const latestById = new Map();
  for (const meeting of readJsonLines(meetingsFile)) {
    if (meeting && typeof meeting.id === "string") latestById.set(meeting.id, meeting);
  }
  meetings.push(...latestById.values());
}

let meetingSequence = meetings.reduce((highest, meeting) => {
  const match = typeof meeting.id === "string" ? meeting.id.match(/(\d+)$/) : null;
  return match ? Math.max(highest, Number(match[1])) : highest;
}, 0);

function nextMeetingId() {
  meetingSequence += 1;
  return `ICT-M-${new Date().getFullYear()}-${String(meetingSequence).padStart(4, "0")}`;
}

function persistMeeting(meeting) {
  const index = meetings.findIndex((entry) => entry.id === meeting.id);
  if (index >= 0) meetings[index] = meeting;
  else meetings.push(meeting);

  if (db.dbEnabled()) {
    const summary = meetingSummary(meeting);
    mirrorToDatabase({
      id: meeting.id,
      kind: "meeting-booking",
      desk: "innovation",
      // The CMS shows these states directly, so each step of the chain is
      // visible: new -> approved -> accepted -> sent, or declined.
      // The CMS never infers Zoom or email outcomes; the payload carries what
      // this process actually did.
      status:
        meeting.status === "sent"
          ? "sent"
          : meeting.status === "accepted"
            ? "accepted"
            : meeting.status === "approved"
              ? "approved"
              : meeting.status === "declined"
                ? "declined"
                : "new",
      payload: {
        fullName: meeting.name,
        email: meeting.email,
        phone: meeting.phone,
        gender: meeting.gender,
        department: meeting.department,
        meetingType: meeting.meetingType,
        meetingTypeLabel: summary.meetingTypeLabel,
        date: meeting.date,
        time: meeting.time,
        timeLabel: summary.timeLabel,
        location: meeting.location || "",
        description: meeting.description,
        zoomRoom: meeting.zoomRoom,
        zoomJoinUrl: meeting.zoomJoinUrl || null,
        zoomMeetingId: meeting.zoomMeeting ? meeting.zoomMeeting.id : null,
        zoomStatus: summary.zoomStatus,
        zoomError: summary.zoomError || "",
        zoomPassword: summary.zoomPassword || "",
        decision: meeting.status,
        decidedBy: meeting.decidedBy || "",
        decidedAt: meeting.decidedAt || "",
        approvedBy: meeting.approvedBy || "",
        approvedAt: meeting.approvedAt || "",
        acceptedBy: meeting.acceptedBy || "",
        acceptedAt: meeting.acceptedAt || "",
        sentBy: meeting.sentBy || "",
        sentAt: meeting.sentAt || ""
      },
      note: meeting.note || ""
    });
  } else {
    appendJsonLine(meetingsFile, meeting);
  }
  return meeting;
}

/** "Thursday, 20 November 2026" for a YYYY-MM-DD string. */
function longDate(dateString) {
  const date = new Date(`${dateString}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return String(dateString || "");
  return date.toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  });
}

/** Today's date at the Center, as YYYY-MM-DD. */
function centerToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isValidDateString(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Every hourly slot a section offers, as "HH:00". */
function sectionSlots(section) {
  return section.slots.slice();
}

/** Turn a 24-hour clock value into "9am", "1pm". */
function clockLabel(hour) {
  const suffix = hour >= 12 ? "pm" : "am";
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${twelve}${suffix}`;
}

/** A booking block reads "9am – 1pm": four hours, not one. */
function slotLabel(time) {
  const hour = Number(String(time).split(":")[0]);
  return `${clockLabel(hour)} – ${clockLabel(hour + 4)}`;
}

/** Bookings that still hold their slot. Declined or cancelled ones release it. */
function activeMeetings() {
  return meetings.filter((meeting) => meeting.status === "pending" || meeting.status === "accepted");
}


/*
 * The Zoom room holds one meeting at a time, so a block accepted on either
 * section closes that same block everywhere — the room is the shared resource.
 */
function zoomRoomBusy(date, time, ignoreId = null) {
  return activeMeetings().some(
    (meeting) => meeting.date === date && meeting.time === time && meeting.id !== ignoreId
  );
}

function meetingAvailability(meetingType, fromDate, dayCount) {
  const section = MEETING_BLOCKS[meetingType] || MEETING_BLOCKS.facility;

  const days = [];
  for (let offset = 0; offset < dayCount; offset += 1) {
    const date = addDays(fromDate, offset);
    const slots = sectionSlots(section).map((time) => {
      const taken = zoomRoomBusy(date, time);
      return {
        time,
        label: slotLabel(time),
        taken,
        zoom: taken ? "Zoom room booked" : "Zoom room free"
      };
    });
    days.push({
      date,
      weekday: new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" }),
      slots,
      free: slots.filter((slot) => !slot.taken).length
    });
  }

  return {
    section: {
      id: section.id,
      label: section.label,
      summary: section.summary,
      room: section.room,
      durationHours: 4,
      opens: `${String(section.firstHour).padStart(2, "0")}:00`,
      closes: `${String(section.lastHour).padStart(2, "0")}:00`,
      opensLabel: clockLabel(section.firstHour),
      closesLabel: clockLabel(section.lastHour)
    },
    from: fromDate,
    today: centerToday(),
    days
  };
}

function meetingSummary(meeting) {
  const section = MEETING_BLOCKS[meeting.meetingType] || MEETING_BLOCKS.facility;
  return {
    id: meeting.id,
    status: meeting.status,
    createdAt: meeting.createdAt,
    decidedAt: meeting.decidedAt || null,
    meetingType: meeting.meetingType,
    meetingTypeLabel: section.label,
    sectionLabel: section.label,
    date: meeting.date,
    dateLabel: longDate(meeting.date),
    time: meeting.time,
    timeLabel: slotLabel(meeting.time),
    durationHours: 4,
    room: meeting.room || section.room,
    zoomRoom: meeting.zoomRoom || section.room,
    zoomAccount: meeting.zoomAccount || config.zoomAccount,
    zoomLink: meeting.zoomJoinUrl || meeting.zoomLink || "",
    zoomReservedAt: meeting.zoomReservedAt || null,
    // "created" once Zoom holds a real meeting; "recorded" when the booking is
    // held but Zoom has not been called (no credentials, or an API failure).
    // "cancelled" is set when an accepted booking is released and Zoom really
    // removed the meeting, which is not the same as never having one.
    //
    // "cancellation-failed" is the case that must never be disguised: the
    // booking was released, Zoom refused to delete, and the room is still open.
    // Reported as "cancelled" it would tell everyone the meeting is off while a
    // client holds a working link to it.
    zoomStatus: meeting.zoomUncancelled && !meeting.zoomCancelled
      ? "cancellation-failed"
      : meeting.zoomCancelled
        ? "cancelled"
        : meeting.zoomMeeting || meeting.zoomJoinUrl
          ? "created"
          : meeting.zoomReservedAt
            ? "recorded"
            : "none",
    zoomMeetingId: (meeting.zoomMeeting && meeting.zoomMeeting.id) || "",
    zoomStartUrl: (meeting.zoomMeeting && meeting.zoomMeeting.startUrl) || "",
    zoomPassword: (meeting.zoomMeeting && meeting.zoomMeeting.password) || "",
    zoomCreatedAt: (meeting.zoomMeeting && meeting.zoomMeeting.createdAt) || null,
    zoomError: meeting.zoomError || "",
    name: meeting.name,
    gender: meeting.gender,
    phone: meeting.phone,
    email: meeting.email,
    department: meeting.department,
    location: meeting.location || "",
    description: meeting.description,
    note: meeting.note || "",
    emailedAt: meeting.emailedAt || null
  };
}

function validateMeetingBooking(payload) {
  const value = normalizePayload(payload);

  // Name the field that is actually missing. The old message said "including
  // the date and time" for every failure, so a visitor who left the gender
  // unselected was told to check their date — and had no way to find the fault.
  const FIELD_NAMES = {
    name: "your full name",
    gender: "your gender",
    phone: "your phone number",
    email: "your email address",
    department: "your department",
    description: "a short description of the meeting",
    meetingType: "where the meeting will hold",
    date: "the date",
    time: "the time"
  };
  const required = Object.keys(FIELD_NAMES);
  for (const key of required) {
    if (typeof value[key] !== "string" || !value[key].trim()) {
      return `Please provide ${FIELD_NAMES[key]}.`;
    }
  }

  if (!isEmailAddress(value.email)) return "Please enter a valid email address.";
  if (!isPhoneNumber(value.phone)) return "Please enter a valid phone number.";
  if (!GENDER_OPTIONS.includes(value.gender)) return "Choose a valid gender option.";

  const section = MEETING_BLOCKS[value.meetingType];
  if (!section) return "Choose a valid meeting type.";

  if (!isValidDateString(value.date)) return "Choose a valid date from the calendar.";

  const today = centerToday();
  if (value.date < today) return "That date has already passed. Choose another day.";
  if (value.date > addDays(today, 120)) return "Bookings open 120 days ahead. Choose an earlier date.";

  if (!sectionSlots(section).includes(value.time)) {
    const starts = sectionSlots(section).map((time) => slotLabel(time)).join(" or ");
    return `Choose a four-hour block: ${starts}.`;
  }

  if (value.meetingType === "outside" && (typeof value.location !== "string" || !value.location.trim())) {
    return "Please provide the meeting location.";
  }

  const limits = { name: 120, phone: 30, email: 120, department: 120, description: 3000, location: 240 };
  for (const [key, maxLength] of Object.entries(limits)) {
    if (value[key] === undefined || value[key] === null) continue;
    if (typeof value[key] !== "string" || value[key].length > maxLength) {
      return "One or more fields are invalid or exceed the allowed length.";
    }
  }

  if (hasControlCharacters(value)) return "One or more fields contain characters that are not allowed.";
  return null;
}

function meetingDeskMessage(meeting) {
  const summary = meetingSummary(meeting);
  const details = [
    ["Meeting request", meeting.id],
    ["Section", summary.meetingTypeLabel],
    ["Date", longDate(meeting.date)],
    ["Time", `${summary.timeLabel} (WAT)`],
    ["Name", meeting.name],
    ["Gender", meeting.gender],
    ["Email", meeting.email],
    ["Phone number", meeting.phone],
    ["Department / company", meeting.department],
    ...(meeting.location ? [["Location", meeting.location]] : []),
    ["Details", meeting.description],
    ["Payment", "Onsite, after the meeting is confirmed"],
    ["Submitted", meeting.createdAt]
  ];
  const heading = `New meeting request — ${summary.meetingTypeLabel}`;
  return {
    kind: "meeting-request",
    subject: `${meeting.id} — ${summary.meetingTypeLabel} — ${longDate(meeting.date)} ${summary.timeLabel}`,
    replyTo: meeting.email,
    heading,
    details,
    text: renderText(heading, details),
    html: renderHtml(heading, details, new Date(meeting.createdAt).toUTCString())
  };
}

/**
 * The link email: the meeting exists on Zoom and the officer has pressed Send.
 *
 * This is the only message that carries a join link, and it goes out only when
 * a person decides it should. `note` is whatever the officer typed beside the
 * Send button, so they can add instructions without editing code.
 */
function meetingLinkMessage(meeting, note = "") {
  const summary = meetingSummary(meeting);
  const firstName = String(meeting.name).split(/\s+/)[0] || "there";
  const when = `${longDate(meeting.date)} at ${summary.timeLabel} (WAT)`;

  const rows = [
    ["Reference", meeting.id],
    ["Section", summary.meetingTypeLabel],
    ["Date", longDate(meeting.date)],
    ["Time", `${summary.timeLabel} (four hours)`],
    ["Room", summary.zoomRoom],
    ...(meeting.location ? [["Location", meeting.location]] : []),
    ["Join link", summary.zoomLink],
    ...(summary.zoomPassword ? [["Passcode", summary.zoomPassword]] : []),
    ...(summary.zoomMeetingId ? [["Zoom meeting ID", summary.zoomMeetingId]] : []),
    ...(note ? [["Message from the team", note]] : [])
  ];

  const text = [
    `Hello ${firstName},`,
    "",
    `Your meeting with the ICT Innovation Center is confirmed for ${when}.`,
    "",
    "Here is the Zoom room:",
    "",
    ...(summary.zoomLink ? [summary.zoomLink] : []),
    ...(summary.zoomPassword ? ["", `Passcode: ${summary.zoomPassword}`] : []),
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    "Please join five minutes before the start time.",
    "Payment for the service is made onsite on the day, so there is nothing to pay now.",
    "",
    "ICT Innovation Center",
    "University of Nigeria, Nsukka"
  ].join("\n");

  const html = `<div style="font:400 14px/1.7 Arial,sans-serif;color:#111;max-width:600px;">
    <p>Hello ${escapeHtml(firstName)},</p>
    <p><strong>Your meeting with the ICT Innovation Center is confirmed for ${escapeHtml(when)}.</strong></p>
    ${summary.zoomLink ? `<p style="font-size:16px;"><a href="${escapeHtml(summary.zoomLink)}">Join the Zoom meeting</a></p><p style="color:#555;font-size:13px;">${escapeHtml(summary.zoomLink)}</p>` : ""}
    ${summary.zoomPassword ? `<p>Passcode: <strong>${escapeHtml(summary.zoomPassword)}</strong></p>` : ""}
    <table role="presentation" cellpadding="0" cellspacing="0" style="font:400 13px/1.8 Arial,sans-serif;color:#222;">
      ${rows
        .filter(([label]) => label !== "Join link" && label !== "Passcode")
        .map(([label, value]) => `<tr><td style="padding-right:14px;color:#555;">${escapeHtml(String(label))}</td><td>${escapeHtml(String(value))}</td></tr>`)
        .join("")}
    </table>
    <p>Please join five minutes before the start time.</p>
    <p>Payment for the service is made onsite on the day, so there is nothing to pay now.</p>
    <p style="color:#555;">ICT Innovation Center<br>University of Nigeria, Nsukka</p>
  </div>`;

  return {
    kind: "meeting-link",
    subject: `Your Zoom link — ${longDate(meeting.date)} — ${meeting.id}`,
    replyTo: config.innovationEmail,
    heading: "Your Zoom room is ready",
    details: rows,
    text,
    html,
    // Given to EmailJS so a designed template can use them by name.
    variables: {
      meeting_id: meeting.id,
      meeting_date: longDate(meeting.date),
      meeting_time: summary.timeLabel,
      zoom_link: summary.zoomLink || "",
      zoom_passcode: summary.zoomPassword || "",
      zoom_meeting_id: summary.zoomMeetingId || "",
      room: summary.zoomRoom || "",
      section: summary.meetingTypeLabel || "",
      client_name: meeting.name || "",
      officer_note: note || ""
    }
  };
}

function meetingDecisionMessage(meeting, action, note) {
  const summary = meetingSummary(meeting);
  const firstName = String(meeting.name).split(" ")[0];
  const accepted = action === "accepted";
  const when = `${longDate(meeting.date)} at ${summary.timeLabel} (WAT)`;

  const lines = [
    `Hello ${firstName},`,
    "",
    accepted
      ? `Your meeting request has been accepted. We will see you on ${when}.`
      : "We are sorry, but we cannot host this meeting on the date you chose.",
    "",
    `Reference: ${meeting.id}`,
    `Section: ${summary.meetingTypeLabel}`,
    ...(meeting.location ? [`Location: ${meeting.location}`] : []),
    ...(accepted
      ? [
          `Time frame: ${summary.timeLabel} (four hours)`,
          `Room: ${summary.zoomRoom}`,
          `Zoom account: ${summary.zoomAccount}`,
          ...(summary.zoomMeetingId ? [`Zoom meeting ID: ${summary.zoomMeetingId}`] : []),
          ...(summary.zoomPassword ? [`Zoom passcode: ${summary.zoomPassword}`] : []),
          ...(summary.zoomLink ? [`Join link: ${summary.zoomLink}`] : []),
          "The Zoom room is reserved for your block; join five minutes before the start."
        ]
      : []),
    ...(note ? [`Message from the team: ${note}`] : []),
    "",
    accepted
      ? "Payment for the service is made onsite on the day, so there is nothing to pay now."
      : "You are welcome to send another request for a different date.",
    "",
    "ICT Innovation Center",
    "University of Nigeria, Nsukka"
  ];

  const text = lines.join("\n");
  const html = `<div style="font:400 14px/1.7 Arial,sans-serif;color:#111;max-width:600px;">
    <p>Hello ${escapeHtml(firstName)},</p>
    <p><strong>${
      accepted
        ? `Your meeting request has been accepted for ${escapeHtml(when)}.`
        : "We are sorry, but we cannot host this meeting on the date you chose."
    }</strong></p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="font:400 13px/1.8 Arial,sans-serif;color:#222;">
      <tr><td style="padding-right:14px;color:#555;">Reference</td><td>${escapeHtml(meeting.id)}</td></tr>
      <tr><td style="padding-right:14px;color:#555;">Section</td><td>${escapeHtml(summary.meetingTypeLabel)}</td></tr>
      ${meeting.location ? `<tr><td style="padding-right:14px;color:#555;">Location</td><td>${escapeHtml(meeting.location)}</td></tr>` : ""}
      ${accepted ? `<tr><td style="padding-right:14px;color:#555;">Time frame</td><td>${escapeHtml(summary.timeLabel)} (four hours)</td></tr>` : ""}
      ${accepted ? `<tr><td style="padding-right:14px;color:#555;">Zoom room</td><td>${escapeHtml(summary.zoomRoom)} · ${escapeHtml(summary.zoomAccount)}</td></tr>` : ""}
      ${accepted && summary.zoomMeetingId ? `<tr><td style="padding-right:14px;color:#555;">Zoom meeting ID</td><td>${escapeHtml(summary.zoomMeetingId)}${summary.zoomPassword ? ` · passcode ${escapeHtml(summary.zoomPassword)}` : ""}</td></tr>` : ""}
      ${accepted && summary.zoomLink ? `<tr><td style="padding-right:14px;color:#555;">Join link</td><td><a href="${escapeHtml(summary.zoomLink)}">${escapeHtml(summary.zoomLink)}</a></td></tr>` : ""}
      ${note ? `<tr><td style="padding-right:14px;color:#555;">Message</td><td>${escapeHtml(note)}</td></tr>` : ""}
    </table>
    <p>${
      accepted
        ? "Payment for the service is made onsite on the day, so there is nothing to pay now."
        : "You are welcome to send another request for a different date."
    }</p>
    <p style="color:#555;">ICT Innovation Center<br>University of Nigeria, Nsukka</p>
  </div>`;

  return {
    kind: accepted ? "meeting-accepted" : "meeting-declined",
    subject: accepted
      ? `Your meeting is confirmed — ${longDate(meeting.date)} — ${meeting.id}`
      : `Meeting request declined — ${meeting.id}`,
    replyTo: config.innovationEmail,
    heading: accepted ? "Meeting confirmed" : "Meeting declined",
    details: [
      ["Reference", meeting.id],
      ["Section", summary.meetingTypeLabel],
      ["Date", longDate(meeting.date)],
      ["Time", summary.timeLabel],
      ...(note ? [["Message", note]] : [])
    ],
    text,
    html
  };
}

/* ==========================================================================
   Unit requests — student email creation and Webometrics support
   ==========================================================================

   Two forms that were previously plain email links now collect structured
   requests and deliver them to their own unit desk:

     website      — a student email (…@unn.edu.ng) creation request
     webometrics  — a lecturer's Google Scholar / ORCID issue or account help

   Both are stored as they arrive (append-only ndjson, latest line per id wins)
   so a refresh, a restart or a busy desk never loses a request.
   -------------------------------------------------------------------------- */

const UNIT_REQUESTS_FILE = path.join(config.dataDir, "unit-requests.ndjson");

const unitRequests = [];
{
  const latestById = new Map();
  for (const request of readJsonLines(UNIT_REQUESTS_FILE)) {
    if (request && typeof request.id === "string") latestById.set(request.id, request);
  }
  unitRequests.push(...latestById.values());
}

let unitRequestSequence = unitRequests.reduce((highest, request) => {
  const match = typeof request.id === "string" ? request.id.match(/(\d+)$/) : null;
  return match ? Math.max(highest, Number(match[1])) : highest;
}, 0);

const UNIT_REQUEST_PREFIX = {
  website: "ICT-W-",
  webometrics: "ICT-WM-",
  customer: "ICT-C-",
  training: "ICT-T-",
  networking: "ICT-N-",
  hardware: "ICT-H-",
  software: "ICT-S-"
};

function nextUnitRequestId(kind) {
  unitRequestSequence += 1;
  const prefix = UNIT_REQUEST_PREFIX[kind] || "ICT-U-";
  return `${prefix}${new Date().getFullYear()}-${String(unitRequestSequence).padStart(4, "0")}`;
}

function persistUnitRequest(request) {
  const index = unitRequests.findIndex((entry) => entry.id === request.id);
  if (index >= 0) unitRequests[index] = request;
  else unitRequests.push(request);

  if (db.dbEnabled()) {
    mirrorToDatabase({
      id: request.id,
      kind: `unit-request:${request.kind}`,
      desk: request.kind,
      status: request.status === "closed" ? "closed" : request.status === "in-progress" ? "in-progress" : "new",
      payload: request,
      note: request.note || ""
    });
  } else {
    appendJsonLine(UNIT_REQUESTS_FILE, request);
  }
  return request;
}

/* --- The two public forms ------------------------------------------------- */

const STUDENT_EMAIL_DOMAINS = ["unn.edu.ng"];

const EMAIL_ACCOUNT_PURPOSES = [
  "Student email address",
  "Portal and results access",
  "Course registration",
  "SIWES / internship correspondence",
  "Final year project"
];

const WEBOMETRICS_TOPICS = [
  { id: "scholar-new", label: "Create a Google Scholar account", summary: "Start a new Scholar profile with your verified UNN email address." },
  { id: "scholar-recover", label: "Recover my Google Scholar account", summary: "Regain access to a profile you can no longer open." },
  { id: "scholar-update", label: "Update my Scholar profile", summary: "Correct your name, affiliation, photo or publication list." },
  { id: "orcid", label: "ORCID iD setup or recovery", summary: "Create an ORCID iD or get back into an existing one." },
  { id: "publication", label: "Publication not appearing", summary: "A paper is missing from your profile or is credited to someone else." },
  { id: "other", label: "Something else", summary: "Any other research visibility or account issue." }
];

const UNIT_REQUEST_SCHEMAS = {
  website: {
    required: ["fullName", "gender", "phone", "personalEmail", "registrationNumber", "department", "faculty", "level", "purpose"],
    lengths: {
      fullName: 120, gender: 40, phone: 30, personalEmail: 160, otherEmail: 160,
      registrationNumber: 40, department: 120, faculty: 120, level: 40,
      programme: 120, purpose: 120, notes: 1500
    },
    options: { purpose: EMAIL_ACCOUNT_PURPOSES }
  },
  webometrics: {
    required: ["fullName", "staffEmail", "department", "topic", "description"],
    lengths: {
      fullName: 120, staffEmail: 160, phone: 30, staffId: 60, department: 120,
      faculty: 120, topic: 60, scholarUrl: 300, publicationTitle: 300, description: 3000
    },
    options: { topic: WEBOMETRICS_TOPICS.map((topic) => topic.id) }
  }
};

const LEVEL_OPTIONS = ["100", "200", "300", "400", "500", "600", "Postgraduate"];

function validateUnitRequest(kind, payload) {
  const schema = UNIT_REQUEST_SCHEMAS[kind];
  if (!schema) return "That form is not available.";

  const value = normalizePayload(payload);

  if (kind === "website") {
    // A UNN address must be issued to a UNN mail domain; anything else is a typo
    // or someone outside the university.
    const proposed = value.otherEmail || value.personalEmail;
    if (proposed) {
      const domain = String(proposed).toLowerCase().split("@")[1] || "";
      const allowed = STUDENT_EMAIL_DOMAINS.some((entry) => domain === entry || domain.endsWith(`.${entry}`));
      if (!allowed) {
        return "The email you are creating must end with @unn.edu.ng. Check the address you entered.";
      }
    }
  }

  if (kind === "webometrics") {
    if (value.topic && !schema.options.topic.includes(value.topic)) {
      return "Choose what you need help with.";
    }
    if (value.topic === "scholar-recover" && !String(value.scholarUrl || "").trim()) {
      return "Paste the Scholar profile link so the team can find your account.";
    }
  }

  for (const key of schema.required) {
    const raw = value[key];
    if (typeof raw !== "string" || !raw.trim()) {
      return kind === "website"
        ? "Please complete every field, including the account you want created."
        : "Please complete every field, including the issue you are describing.";
    }
  }

  for (const [key, max] of Object.entries(schema.lengths)) {
    if (typeof value[key] === "string" && value[key].length > max) {
      return "One of the answers is too long. Please shorten it.";
    }
  }

  const email = kind === "website" ? value.personalEmail : value.staffEmail;
  if (!isEmailAddress(email)) return "Please enter a valid email address.";

  if (kind === "website" && value.otherEmail && !isEmailAddress(value.otherEmail)) {
    return "Please enter a valid address for the account you want created.";
  }

  if (value.phone && !isPhoneNumber(value.phone)) return "Please enter a valid phone number.";

  if (kind === "website" && value.gender && !GENDER_OPTIONS.includes(value.gender)) {
    return "Choose a valid gender option.";
  }

  if (kind === "website" && value.level && !LEVEL_OPTIONS.includes(value.level)) {
    return "Choose your current level.";
  }

  return null;
}

function unitRequestSummary(request) {
  return {
    ...request,
    topicLabel:
      request.kind === "webometrics"
        ? (WEBOMETRICS_TOPICS.find((topic) => topic.id === request.topic) || {}).label || request.topic || ""
        : ""
  };
}

function countUnitRequests(kind) {
  const list = unitRequests.filter((request) => request.kind === kind);
  return {
    open: list.filter((request) => request.status === "open").length,
    inProgress: list.filter((request) => request.status === "in-progress").length,
    closed: list.filter((request) => request.status === "closed").length
  };
}

/* --- Email to the unit desk ------------------------------------------------ */

function unitRequestMessage(kind, request) {
  const isEmail = kind === "website";
  const heading = isEmail ? "Student email creation request" : "Webometrics support request";
  const rows = [];

  if (isEmail) {
    rows.push(["Student", request.fullName]);
    rows.push(["Registration number", request.registrationNumber]);
    rows.push(["Department", request.department]);
    rows.push(["Faculty", request.faculty]);
    rows.push(["Level", request.level]);
    if (request.programme) rows.push(["Programme", request.programme]);
    rows.push(["Personal email", request.personalEmail]);
    if (request.otherEmail) rows.push(["Account to create", request.otherEmail]);
    rows.push(["Purpose", request.purpose]);
    rows.push(["Phone number", request.phone]);
    rows.push(["Gender", request.gender]);
  } else {
    rows.push(["Lecturer", request.fullName]);
    rows.push(["Staff email", request.staffEmail]);
    rows.push(["Department", request.department]);
    if (request.faculty) rows.push(["Faculty", request.faculty]);
    if (request.staffId) rows.push(["Staff ID", request.staffId]);
    if (request.phone) rows.push(["Phone number", request.phone]);
    rows.push(["Topic", (WEBOMETRICS_TOPICS.find((topic) => topic.id === request.topic) || {}).label || request.topic]);
    if (request.scholarUrl) rows.push(["Scholar / ORCID link", request.scholarUrl]);
    if (request.publicationTitle) rows.push(["Publication", request.publicationTitle]);
  }

  if (request.notes) rows.push(["Notes", request.notes]);

  const details = rows.filter(([, value]) => value);
  const text = [
    `${heading} — ${request.id}`,
    "",
    ...details.map(([label, value]) => `${label}: ${value}`),
    "",
    `Description: ${request.description}`,
    "",
    `Received: ${request.createdAt}`
  ].join("\n");

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;color:#111;line-height:1.6;max-width:620px;">
    <p style="font-size:11px;letter-spacing:2px;color:#777;margin:0 0 6px;">ICT INNOVATION CENTER · UNN</p>
    <h2 style="margin:0 0 4px;font-size:20px;">${heading}</h2>
    <p style="margin:0 0 18px;color:#555;">Reference <strong>${request.id}</strong></p>
    <table style="border-collapse:collapse;width:100%;">
      ${details
        .map(
          ([label, value]) =>
            `<tr><td style="padding:6px 12px 6px 0;color:#666;white-space:nowrap;vertical-align:top;">${escapeHtml(label)}</td><td style="padding:6px 0;"><strong>${escapeHtml(value)}</strong></td></tr>`
        )
        .join("")}
    </table>
    <div style="margin:18px 0;padding:14px 16px;background:#f6f6f6;border-left:2px solid #111;">
      <p style="margin:0;white-space:pre-wrap;">${escapeHtml(request.description)}</p>
    </div>
    <p style="color:#777;font-size:12px;">Received ${escapeHtml(request.createdAt)}</p>
  </div>`;

  return {
    kind: `${kind === "website" ? "website" : "webometrics"}-request`,
    subject: `${heading} — ${request.id} — ${request.fullName}`,
    replyTo: request.personalEmail || request.staffEmail,
    heading,
    details,
    text,
    html
  };
}

function unitRequestDecisionMessage(request, note) {
  const isEmail = request.kind === "website";
  const first = String(request.fullName || "").split(/\s+/)[0] || "there";
  const to = isEmail ? request.personalEmail : request.staffEmail;

  const heading = isEmail ? "Your UNN email is ready" : "Your Webometrics request is resolved";
  const body = note
    ? note
    : isEmail
      ? "Your student email address has been created. Sign in with the password you receive from the ICT Center and change it on first use."
      : "The Webometrics Unit has finished work on your request.";

  const details = [
    ["Reference", request.id],
    ...(isEmail
      ? [
          ["Address", request.otherEmail || request.personalEmail],
          ["Sign-in", "https://mail.unn.edu.ng"]
        ]
      : [["Topic", (WEBOMETRICS_TOPICS.find((topic) => topic.id === request.topic) || {}).label || request.topic]])
  ];

  const text = [
    `Dear ${first},`,
    "",
    heading + ".",
    "",
    ...details.map(([label, value]) => `${label}: ${value}`),
    "",
    body,
    "",
    "ICT Innovation Center",
    "University of Nigeria, Nsukka"
  ].join("\n");

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;color:#111;line-height:1.6;max-width:600px;">
    <h2 style="margin:0 0 14px;font-size:20px;">${heading}</h2>
    <p>Dear ${escapeHtml(first)},</p>
    <table style="border-collapse:collapse;margin:14px 0;">
      ${details
        .map(([label, value]) => `<tr><td style="padding:5px 14px 5px 0;color:#666;">${escapeHtml(label)}</td><td><strong>${escapeHtml(value)}</strong></td></tr>`)
        .join("")}
    </table>
    <p style="white-space:pre-wrap;">${escapeHtml(body)}</p>
    <p style="color:#555;margin-top:22px;">ICT Innovation Center<br>University of Nigeria, Nsukka</p>
  </div>`;

  return {
    kind: `${isEmail ? "website" : "webometrics"}-decided`,
    subject: `${heading} — ${request.id}`,
    replyTo: config.innovationEmail,
    heading,
    details,
    text,
    html,
    to
  };
}

/* --- Public handlers ------------------------------------------------------- */

async function handleUnitRequestCreate(request, response, kind) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response)) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const error = validateUnitRequest(kind, payload);
  if (error) {
    sendJson(response, 400, { error });
    return;
  }

  const value = normalizePayload(payload);
  const now = new Date().toISOString();
  const desk = kind === "website" ? "website" : "webometrics";

  const record = {
    id: nextUnitRequestId(kind),
    kind: desk,
    status: "open",
    createdAt: now,
    note: "",
    decidedAt: null,
    to: desk
  };

  if (kind === "website") {
    Object.assign(record, {
      fullName: value.fullName.trim(),
      gender: value.gender,
      phone: value.phone.trim(),
      personalEmail: value.personalEmail.trim(),
      otherEmail: (value.otherEmail || "").trim(),
      registrationNumber: value.registrationNumber.trim(),
      department: value.department.trim(),
      faculty: value.faculty.trim(),
      level: value.level,
      programme: (value.programme || "").trim(),
      purpose: value.purpose,
      description: (value.notes || "").trim() || value.purpose
    });
  } else {
    Object.assign(record, {
      fullName: value.fullName.trim(),
      staffEmail: value.staffEmail.trim(),
      phone: (value.phone || "").trim(),
      staffId: (value.staffId || "").trim(),
      department: value.department.trim(),
      faculty: (value.faculty || "").trim(),
      topic: value.topic,
      scholarUrl: (value.scholarUrl || "").trim(),
      publicationTitle: (value.publicationTitle || "").trim(),
      description: value.description.trim()
    });
  }

  persistUnitRequest(record);
  console.log(`[desk] ${record.id} ${kind} request from ${record.fullName}`);

  // The desk receives the request as email as well as on the dashboard.
  deliver(unitRequestMessage(kind, record), { requestId: record.id }).catch((deliveryError) =>
    console.error(`[desk] Could not email the ${desk} desk:`, deliveryError.message)
  );

  // Live desks only get a nudge; they refetch through the protected endpoint.
  notifyStaff();

  sendJson(response, 201, { request: unitRequestSummary(record), desk }, {});
}

/* --- Desk handlers --------------------------------------------------------- */

/* --- Zoom room -------------------------------------------------------------
 * Two separate things happen to a booking:
 *
 *   1. Accepting reserves the room and the four-hour block, and the client's
 *      confirmation email carries the room and the time frame. This never
 *      touches Zoom.
 *   2. "Put it on Zoom" on the accepted card creates the real scheduled
 *      meeting on the Unit's account (see createZoomMeeting below), and the
 *      join link is emailed only after Zoom confirms it.
 *
 * Keeping them apart means a reply can go out even when Zoom is unreachable,
 * and no email ever promises a meeting link that does not exist.
 */

function zoomJoinLink(meeting) {
  const template = config.zoomLinkTemplate;
  if (!template) return "";
  return template
    .replace(/\{room\}/g, encodeURIComponent(meeting.zoomRoom || "ICT Conference Room"))
    .replace(/\{id\}/g, encodeURIComponent(meeting.id || ""))
    .replace(/\{date\}/g, encodeURIComponent(meeting.date || ""));
}

/*
 * --- Zoom API (Server-to-Server OAuth) -------------------------------------
 * Zoom cannot be driven from an email address alone: the account must issue a
 * Server-to-Server OAuth app (Account ID, Client ID, Client Secret) with the
 * meeting-write scope ("meeting:write:meeting:admin", or "meeting:write:admin" on
 * older accounts). Those live in the environment, never in the browser.
 *
 * The token is cached for its lifetime, and every failure is turned into a
 * plain-English reason so the officer sees why Zoom did not create a meeting
 * instead of a stack trace.
 */
// Overridable so a test double can stand in for Zoom; unset means the real API.
const ZOOM_OAUTH_URL = (process.env.ZOOM_OAUTH_URL || "https://zoom.us/oauth/token").trim();
const ZOOM_API_BASE = (process.env.ZOOM_API_BASE || "https://api.zoom.us/v2").trim();

const zoomState = {
  token: "",
  tokenExpiresAt: 0,
  lastError: ""
};

function zoomConfigured() {
  return Boolean(config.zoomAccountId && config.zoomClientId && config.zoomClientSecret);
}

function zoomStatus() {
  return {
    configured: zoomConfigured(),
    account: config.zoomAccount,
    durationMinutes: config.zoomMeetingDurationMinutes,
    reason: zoomConfigured()
      ? ""
      : "Add ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID and ZOOM_CLIENT_SECRET to create the meeting on Zoom automatically.",
    lastError: zoomState.lastError
  };
}

/** A short, human explanation for a Zoom API failure. */
function zoomErrorMessage(status, body) {
  const code = body && (body.code || (body.error && body.error.code));
  const message = (body && (body.message || (body.error && body.error.message))) || "";

  if (status === 401) {
    return "Zoom rejected the credentials. Check the Account ID, Client ID and Client Secret, and that the app is activated.";
  }
  if (status === 403) {
    return `The Zoom app is not allowed to do this${code ? ` (code ${code})` : ""}. In the Zoom app, under Scopes, add "meeting:write:meeting:admin" (older accounts show "meeting:write:admin"), then reactivate the app.`;
  }
  if (status === 404) {
    return `Zoom does not know the account ${config.zoomAccount}. Check ZOOM_ACCOUNT — it must be the licensed user the meetings belong to.`;
  }
  if (status === 429) {
    return "Zoom is rate-limiting this account. Try again in a moment.";
  }
  if (code === 300) {
    return "That Zoom account is not allowed to schedule meetings on this licence.";
  }
  return message
    ? `Zoom said: ${message}${code ? ` (code ${code})` : ""}`
    : `Zoom returned HTTP ${status}.`;
}

async function zoomAccessToken() {
  if (zoomState.token && Date.now() < zoomState.tokenExpiresAt - 60_000) return zoomState.token;

  const basic = Buffer.from(`${config.zoomClientId}:${config.zoomClientSecret}`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "account_credentials",
    account_id: config.zoomAccountId
  });

  const response = await fetch(ZOOM_OAUTH_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    // The OAuth endpoint explains itself in `reason`; that is worth more than
    // the HTTP status on its own.
    const detail = payload.reason || payload.message || "";
    const friendly = zoomErrorMessage(response.status, payload);
    throw new Error(detail ? `${friendly} Zoom said: ${detail}.` : friendly);
  }

  zoomState.token = payload.access_token;
  zoomState.tokenExpiresAt = Date.now() + Number(payload.expires_in || 3600) * 1000;
  return zoomState.token;
}

/**
 * Create the scheduled Zoom meeting for an accepted booking.
 *
 * The four-hour block is booked as one meeting, starting at the block's hour in
 * West Africa Time. Returns { ok, meeting } or { ok: false, reason }.
 */
async function createZoomMeeting(meeting) {
  if (!zoomConfigured()) {
    return { ok: false, reason: zoomStatus().reason, skipped: true };
  }

  const [hour, minute] = String(meeting.time || "09:00").split(":");
  const startTime = `${meeting.date}T${String(hour).padStart(2, "0")}:${String(minute || "00").padStart(2, "0")}:00`;

  const topic = `ICT Innovation Center — ${meeting.name}${
    meeting.meetingType === "outside" ? " (outside visit)" : ""
  }`;
  const agenda = [
    `${meeting.id} · ${meeting.department || "UNN"}`,
    `Officer note: ${String(meeting.note || "").slice(0, 300)}`,
    `Client: ${meeting.email}`
  ].join("\n");

  try {
    const token = await zoomAccessToken();
    const response = await fetch(
      `${ZOOM_API_BASE}/users/${encodeURIComponent(config.zoomAccount)}/meetings`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          topic,
          type: 2, // scheduled meeting
          start_time: startTime,
          duration: config.zoomMeetingDurationMinutes,
          timezone: "Africa/Lagos",
          agenda,
          settings: {
            join_before_host: true,
            waiting_room: false,
            approval_type: 2,
            audio: "both",
            host_video: true,
            participant_video: true,
            mute_upon_entry: true
          }
        })
      }
    );

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      zoomState.lastError = zoomErrorMessage(response.status, payload);
      return { ok: false, reason: zoomState.lastError };
    }

    zoomState.lastError = "";
    return {
      ok: true,
      meeting: {
        id: String(payload.id || ""),
        topic: payload.topic || topic,
        joinUrl: payload.join_url || "",
        startUrl: payload.start_url || "",
        password: payload.password || "",
        startTime: payload.start_time || startTime,
        duration: payload.duration || config.zoomMeetingDurationMinutes,
        createdAt: new Date().toISOString()
      }
    };
  } catch (error) {
    zoomState.lastError = error.message || "Zoom could not be reached.";
    return { ok: false, reason: zoomState.lastError };
  }
}

async function deleteZoomMeeting(zoomMeetingId) {
  if (!zoomConfigured() || !zoomMeetingId) return { ok: false, skipped: true };
  try {
    const token = await zoomAccessToken();
    // Creating a meeting is POST /users/{user}/meetings, but managing one is
    // /meetings/{id}: Zoom does not accept the user path for delete. I had
    // mirrored the create path here, Zoom answered 404 "endpoint not
    // recognized", and the 404 branch below read that as "already gone" — so a
    // release reported success while the room stayed live. Verified against
    // the real API: /meetings/{id} is the endpoint that answers.
    const response = await fetch(
      `${ZOOM_API_BASE}/meetings/${encodeURIComponent(zoomMeetingId)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` }
      }
    );
    if (response.status === 204) return { ok: true };
    // 404 from this endpoint means the meeting is no longer there.
    if (response.status === 404) return { ok: true, alreadyGone: true };
    const payload = await response.json().catch(() => ({}));
    return { ok: false, reason: zoomErrorMessage(response.status, payload) };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

function reserveZoomRoom(meeting) {
  const block = MEETING_BLOCKS[meeting.meetingType] || MEETING_BLOCKS.facility;
  meeting.room = block.room;
  meeting.zoomRoom = block.room;
  meeting.zoomAccount = config.zoomAccount;
  // The join link only exists once Zoom has actually created the meeting, or
  // when the deployment supplies a fixed ZOOM_LINK template.
  meeting.zoomLink =
    meeting.zoomJoinUrl || zoomJoinLink({ ...meeting, zoomRoom: block.room }) || "";
  meeting.zoomReservedAt = new Date().toISOString();
  meeting.timeLabel = slotLabel(meeting.time);
  meeting.durationHours = 4;
  return meeting;
}

/* --- Live notifications ---------------------------------------------------- */

/*
 * There used to be a staff desk here: nine unit codes, one cookie per desk,
 * a sign-in route and an SSE stream the desks listened to. The desk was
 * removed from the product — the CMS on :4000 is the only way staff see
 * requests now — so nothing can create a session and nothing can subscribe.
 * The publisher below is kept as a no-op seam because the request paths call
 * it: if a live view is ever added back, it plugs in here and no caller
 * changes.
 */
function notifyStaff() {
  /* intentionally empty */
}

function ticketSummary(ticket) {
  return {
    id: ticket.id,
    status: ticket.status,
    createdAt: ticket.createdAt,
    resolvedAt: ticket.resolvedAt || null,
    student: ticket.student,
    issue: {
      id: ticket.issue.id,
      label: ticket.issue.label,
      fee: ticket.issue.fee,
      feeLabel: formatNaira(ticket.issue.fee)
    },
    payment: ticket.payment
      ? {
          reference: ticket.payment.reference,
          amount: ticket.payment.amount,
          amountLabel: formatNaira(ticket.payment.amount),
          method: ticket.payment.method,
          rrr: ticket.payment.rrr || null,
          status: ticket.paymentStatus,
          // True when this "payment" came from the demonstration checkout, so
          // no screen or export can read it as money received.
          demo: Boolean(ticket.payment.demo)
        }
      : null,
    paymentStatus: ticket.paymentStatus,
    description: ticket.description,
    hasReceipt: Boolean(ticket.receiptFile),
    // null until staff decide: "resolved" or "visit" (summoned to the Center)
    outcome: ticket.outcome || null,
    summonedAt: ticket.summonedAt || null,
    note: ticket.note || "",
    messages: Array.isArray(ticket.messages) ? ticket.messages : []
  };
}

/* ==========================================================================
   8. Static files
   --------------------------------------------------------------------------
   Only files that are part of the website may be served. Everything else —
   `.env`, `server.js`, `.git/`, `data/`, README — answers 404, so a
   misconfiguration can never leak credentials or server source.
   ========================================================================== */

const PUBLIC_FILES = new Set(["index.html", "styles.css", "app.js"]);
const PUBLIC_DIRS = ["assets"];

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

function isPublicRequest(relativePath) {
  const normalized = relativePath.split(path.sep).join("/");
  if (PUBLIC_FILES.has(normalized)) return true;
  return PUBLIC_DIRS.some((dir) => normalized.startsWith(`${dir}/`));
}

function serveFile(request, response, filePath, status = 200) {
  fs.stat(filePath, (statError, stats) => {
    if (statError || !stats.isFile()) {
      sendNotFound(request, response);
      return;
    }

    const isHtml = filePath.endsWith(".html");
    const baseHeaders = {
      "Content-Type": CONTENT_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "Last-Modified": stats.mtime.toUTCString(),
      "Cache-Control": isHtml ? "no-cache" : "public, max-age=3600",
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
      ...SECURITY_HEADERS
    };

    // The home page is assembled from the file plus the values in the database
    // before anything is written, because the length of the body is only known
    // once substitution has run. Everything else streams untouched.
    const isHomePage = path.basename(filePath) === "index.html" && db.dbEnabled();

    (isHomePage
      ? renderHomePage(fs.readFileSync(filePath, "utf8")).catch((error) => {
          // A database hiccup must never take the home page down.
          console.error("[content] Render failed, serving the file as-is:", error.message);
          return fs.readFileSync(filePath, "utf8");
        })
      : Promise.resolve(null)
    ).then((rendered) => {
      const body = rendered === null ? fs.readFileSync(filePath) : Buffer.from(rendered, "utf8");

      // The ETag covers the rendered bytes, so an editor's change is never
      // masked by a 304 for a browser that already has the previous version.
      const etag = `W/"${body.length.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;
      const headers = { ...baseHeaders, "Content-Length": body.length, ETag: etag };

      const inm = request.headers["if-none-match"];
      if (status === 200 && typeof inm === "string" && inm.split(",").some((tag) => tag.trim() === etag)) {
        response.writeHead(304, { ETag: etag, "Cache-Control": headers["Cache-Control"] });
        response.end();
        return;
      }

      response.writeHead(status, headers);
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      response.end(body);
    }).catch((error) => {
      console.error("[static] Could not serve", filePath, "-", error.message);
      if (!response.writableEnded) response.destroy();
    });

  });
}

function notFoundPage() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Page not found | ICT Innovation Center</title>
    <meta name="robots" content="noindex">
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
             background: #fff; color: #111; font: 400 15px/1.6 Arial, Helvetica, sans-serif; }
      main { width: min(560px, 100%); }
      .brand { display: inline-flex; align-items: center; gap: 10px; margin-bottom: 42px; text-decoration: none; color: #111; }
      .brand-mark { width: 36px; height: 36px; display: grid; place-items: center; border-radius: 4px; background: #111; color: #fff; font: 700 12px Arial, sans-serif; }
      .brand strong { display: block; font-size: 10px; letter-spacing: 1.2px; }
      .brand small { display: block; color: #555; font-size: 10px; }
      .code { font: 700 11px Arial, sans-serif; letter-spacing: 1.6px; color: #555; }
      h1 { margin: 14px 0 12px; font: 700 clamp(30px, 6vw, 42px)/1.15 Arial, Helvetica, sans-serif; letter-spacing: -1.4px; }
      p { margin: 0 0 28px; color: #333; max-width: 440px; }
      .actions { display: flex; flex-wrap: wrap; gap: 12px; }
      a.button { display: inline-flex; align-items: center; gap: 10px; min-height: 46px; padding: 0 18px;
                 border-radius: 4px; background: #111; color: #fff; font-size: 12px; font-weight: 700; text-decoration: none; }
      a.mail { display: inline-flex; align-items: center; min-height: 46px; color: #111; font-size: 12px;
               font-weight: 700; text-decoration: none; border-bottom: 1px solid #111; }
    </style>
  </head>
  <body>
    <main>
      <a class="brand" href="/">
        <span class="brand-mark" aria-hidden="true">ICT</span>
        <span><strong>ICT INNOVATION CENTER</strong><small>University of Nigeria, Nsukka</small></span>
      </a>
      <p class="code">ERROR 404</p>
      <h1>This page doesn’t exist.</h1>
      <p>The link may be outdated, or the address may have been typed incorrectly. Head back to the homepage and find the team you need.</p>
      <div class="actions">
        <a class="button" href="/">Back to home <span aria-hidden="true">↗</span></a>
        <a class="mail" href="mailto:ict@unn.edu.ng">ict@unn.edu.ng</a>
      </div>
    </main>
  </body>
</html>`;
}

function sendNotFound(request, response) {
  sendHtml(response, 404, notFoundPage());
}

/* --- Content from the database -------------------------------------------- */

/**
 * The website is a static HTML file, which is what makes it fast and simple.
 * Rather than turn it into a template engine, the CMS keeps its editable
 * values in the database and they are substituted into the file as it is sent.
 *
 * The markup keeps its original text as the default, so the site is still
 * complete and correct if the database is off, unreachable, or empty. The
 * CMS's own labels describe which piece of text each row controls.
 */
const CONTENT_SLOTS = [
  // [content key, marker in index.html that gets replaced, how to render]
  //
  // A null marker means the key is listed in the CMS but has nowhere to go yet;
  // `training.heading` used to be one of those, which made it a control that
  // silently did nothing. Every key the CMS offers must appear here with a real
  // marker, or the editor is lying to whoever uses it.
  ["hero.eyebrow", '<span class="eyebrow">UNIVERSITY OF NIGERIA, NSUKKA</span>', (v) => `<span class="eyebrow">${escapeHtml(v)}</span>`],
  ["hero.title", "<h1>Technology for<br>the UNN community.</h1>", (v) => `<h1>${multiline(v)}</h1>`],
  ["hero.intro", '<p class="hero-intro">Campus connectivity, ICT services, practical training, and support for students and staff.</p>', (v) => `<p class="hero-intro">${escapeHtml(v)}</p>`],
  ["hero.note", '<div class="hero-note"><span>One center. Nine specialist teams.</span></div>', (v) => `<div class="hero-note"><span>${escapeHtml(v)}</span></div>`],
  ["units.heading", '<h2 id="units-heading">Nine units. One connected campus.</h2>', (v) => `<h2 id="units-heading">${escapeHtml(v)}</h2>`],
  ["units.intro", "<p>Find the right team and request support.</p>", (v) => `<p>${escapeHtml(v)}</p>`],
  ["training.heading", '<h2 id="training-title">Start your training journey.</h2>', (v) => `<h2 id="training-title">${escapeHtml(v)}</h2>`],

  // `training.caption` is deliberately NOT here: it is computed from the course
  // fees below, because a caption that disagrees with the price list beside it
  // is worse than no caption. The CMS shows it read-only for that reason.
  // The email appears twice in the markup (hero aside and footer). Its marker is
  // therefore a pattern, and the replacer handles every occurrence.
  // Every place the address is printed, whatever class the anchor carries.
  // Matching one exact string missed the footer link, so the CMS edit reached
  // the hero and left the footer showing the old address.
  [
    "contact.email",
    /<a((?:\s+class="[^"]*")?)\s+href="mailto:ict@unn\.edu\.ng">ict@unn\.edu\.ng/g,
    (v) => `<a$1 href="mailto:${escapeHtml(v)}">${escapeHtml(v)}`
  ],
  // The centre's address lives in one place of its own. It used to be matched
  // against the brand line, which reads "University of Nigeria, Nsukka" — a
  // replace there would have rewritten the logo in the header and the footer.
  ["contact.address", '<address class="footer-address">MIS Building, University of Nigeria, Nsukka</address>', (v) => `<address class="footer-address">${escapeHtml(v)}</address>`],
  ["footer.tagline", "<p>Connecting our university<br>to what’s possible.</p>", (v) => `<p>${multiline(v)}</p>`],
  ["footer.credit", '<span class="footer-credit">Designed &amp; built by Peace</span>', (v) => `<span class="footer-credit">${escapeHtml(v)}</span>`]
];

/** Text from a textarea: keep the line breaks the editor typed. */
function multiline(value) {
  return escapeHtml(value).replace(/\r?\n/g, "<br>");
}

/** Cache of database content, refreshed on a short timer. */
const contentCache = { values: null, fetchedAt: 0 };
const CONTENT_TTL_MS = 15_000;

async function currentContent() {
  if (!db.dbEnabled()) return null;
  const now = Date.now();
  if (contentCache.values && now - contentCache.fetchedAt < CONTENT_TTL_MS) return contentCache.values;

  // Serve the last known good copy if the database is briefly unavailable.
  try {
    // Only published rows. `listPublishedContent` filters in the query, so an
    // unpublished draft never travels from the database to the web server; the
    // filter below stays as a belt-and-braces check on the shape of the answer.
    const [rows, units, courses] = await Promise.all([
      db.listPublishedContent(),
      db.listUnits(),
      db.listCourses()
    ]);
    const values = new Map();
    for (const row of rows) {
      if (row.published === false) continue;
      values.set(row.key, row.value);
    }
    contentCache.values = { values, units, courses };
    contentCache.fetchedAt = now;
    return contentCache.values;
  } catch (error) {
    console.error("[content] Could not read content from the database:", error.message);
    return contentCache.values;
  }
}

async function renderHomePage(html) {
  const content = await currentContent();
  if (!content) return html;
  const { values, units = [], courses = [] } = content;

  let out = html;

  for (const [key, marker, render] of CONTENT_SLOTS) {
    if (!marker || !render) continue;
    const value = values.get(key);
    if (value == null || value === "") continue;

    // A marker is either literal text, which appears once, or a pattern for
    // text that appears in more than one place (the contact email is printed in
    // the hero and the footer). Comparing a pattern with `includes` would never
    // match, so the two cases are handled separately.
    if (marker instanceof RegExp) {
      marker.lastIndex = 0;
      if (!marker.test(out)) continue;
      marker.lastIndex = 0;
      out = out.replace(marker, render(value));
      continue;
    }
    if (!out.includes(marker)) continue;
    out = out.split(marker).join(render(value));
  }

  // Training prices come straight from the courses table, so an editor who
  // changes a fee never has to remember to update a caption as well.
  const priced = courses.filter((course) => course.published !== false && Number(course.fee_kobo) > 0);
  if (priced.length) {
    const caption = `Payments: ${priced
      .map((course) => `${formatNaira(Number(course.fee_kobo) / 100)} for ${course.name}`)
      .join(" · ")}`;
    out = out.replace(
      /<p class="payment-caption">[\s\S]*?<\/p>/,
      `<p class="payment-caption">${escapeHtml(caption)}</p>`
    );
  }

  // Unit cards carry data-unit="<id>" in the markup, so an edit in the CMS
  // lands on the right card without the name having to match anything.
  for (const unit of units) {
    const card = findUnitCard(out, unit.id);
    if (!card) continue;
    let updated = card;
    if (unit.name) updated = updated.replace(/<h3>[\s\S]*?<\/h3>/, `<h3>${escapeHtml(unit.name)}</h3>`);
    if (unit.tagline) updated = updated.replace(/<p>[\s\S]*?<\/p>/, `<p>${escapeHtml(unit.tagline)}</p>`);
    if (updated !== card) out = out.replace(card, updated);
  }

  return out;
}

function serveStatic(request, response, pathname) {
  const requestedPath = pathname === "/" || pathname === "" ? "/index.html" : pathname;
  const filePath = path.resolve(ROOT, `.${path.posix.normalize(requestedPath)}`);
  const relativePath = path.relative(ROOT, filePath);

  const outsideRoot = relativePath.startsWith("..") || path.isAbsolute(relativePath);
  if (outsideRoot || !isPublicRequest(relativePath)) {
    sendNotFound(request, response);
    return;
  }

  serveFile(request, response, filePath);
}

/* ==========================================================================
   9. Router and startup
   ========================================================================== */

/* --- Shared guards -------------------------------------------------------- */

function guardSubmit(request, response, limiter = rateLimiter, bucket = "submit") {
  if (!isAllowedOrigin(request)) {
    sendJson(response, 403, { error: "This request was blocked for security reasons." });
    return false;
  }
  const limit = limiter.check(`${bucket}:${clientIp(request)}`);
  if (!limit.allowed) {
    sendJson(
      response,
      429,
      { error: "You have sent several requests in a short time. Please wait a few minutes and try again." },
      { "Retry-After": String(limit.retryAfterSeconds) }
    );
    return false;
  }
  return true;
}

async function readPortalBody(request) {
  // Portal submissions may carry a receipt image, so they get a larger cap.
  return readJsonBody(request, config.maxUploadBytes + 256 * 1024);
}

/* --- Original contact / unit requests ------------------------------------- */

async function handleRequestEndpoint(request, response, route) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response)) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const normalized = normalizePayload(payload);
  const validationError =
    route === "meeting" ? validateMeeting(normalized) : validateServiceRequest(normalized);

  if (validationError) {
    sendJson(response, 400, { error: validationError });
    return;
  }

  const now = new Date();
  const message = route === "meeting" ? meetingMessage(normalized, now) : serviceMessage(normalized, now);

  let result;
  try {
    result = await deliver(message, normalized);
  } catch (error) {
    console.error("[api] delivery crashed:", error.message);
    sendJson(response, 500, { error: "Your request could not be processed. Please try again later." });
    return;
  }

  if (!result.ok) {
    sendJson(response, result.status || 502, { error: result.error });
    return;
  }

  sendJson(response, 200, { message: "Request sent.", channel: result.channel, reference: result.id || null });
}

/* --- Portal: identify ----------------------------------------------------- */

/**
 * The sample roster, so the portal can show where the search reads from.
 * Only available while the built-in sample records are in use and the server is
 * not in production — a real student export is never exposed here.
 */
function handleSampleRoster(request, response) {
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
    return;
  }
  if (!studentRecordsAreSample || config.isProduction) {
    sendJson(response, 403, {
      error: "The sample roster is only available while the built-in sample records are in use."
    });
    return;
  }

  const query = (new URL(request.url, siteOrigin(request)).searchParams.get("q") || "").trim().toLowerCase();
  const all = [...studentRecords.values()];
  const matches = query
    ? all.filter((student) =>
        [student.fullName, student.registrationNumber, student.department, student.faculty, student.level]
          .join(" ")
          .toLowerCase()
          .includes(query)
      )
    : all;

  sendJson(response, 200, {
    sample: true,
    source: studentDirectory.source,
    total: all.length,
    returned: matches.length,
    students: matches.slice(0, 200).map(publicStudent)
  });
}

async function handlePortalLookup(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response, lookupLimiter, "lookup")) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const registrationNumber = typeof payload.registrationNumber === "string" ? payload.registrationNumber.trim() : "";
  const name = typeof payload.name === "string" ? payload.name.trim() : "";

  if (!registrationNumber) {
    sendJson(response, 400, { error: "Enter your registration number to continue." });
    return;
  }
  if (registrationNumber.length > 24) {
    sendJson(response, 400, { error: "That registration number is too long. Check the number and try again." });
    return;
  }
  if (name.length < 2) {
    sendJson(response, 400, { error: "Enter your full name exactly as the university has it." });
    return;
  }
  if (name.length > 120) {
    sendJson(response, 400, { error: "That name is too long. Check the spelling and try again." });
    return;
  }

  const result = findStudent(registrationNumber, name);

  if (result.status === "not-found") {
    sendJson(response, 404, {
      code: "NOT_FOUND",
      error:
        "We couldn’t find a student with that registration number. Check the number, then try again — or visit the ICT Center with your ID card."
    });
    return;
  }

  if (result.status === "mismatch") {
    // Deliberately does not reveal the name on record.
    sendJson(response, 409, {
      code: "NAME_MISMATCH",
      error:
        "That name does not correspond with the name attached to this registration number. Check the spelling of your full name, or visit the ICT Center with your ID card."
    });
    return;
  }

  const student = result.student;
  sendJson(response, 200, {
    student: publicStudent(student),
    recordSource: studentDirectory.source,
    issues: PORTAL_ISSUES.map(publicIssue),
    paymentsEnabled: paymentConfigured(),
    paymentMode: config.paymentMode
  });
}

/* --- Portal: issues ------------------------------------------------------- */

function handlePortalIssues(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET, HEAD" });
    return;
  }
  sendJson(response, 200, {
    issues: PORTAL_ISSUES.map(publicIssue),
    paymentsEnabled: paymentConfigured(),
    paymentMode: config.paymentMode
  });
}

/* --- Portal: payments ----------------------------------------------------- */

async function handlePortalPaymentCreate(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response, lookupLimiter, "payment")) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const method = payload.method === "transfer" ? "transfer" : payload.method === "card" ? "card" : "";
  if (!method) {
    sendJson(response, 400, { error: "Choose how you would like to pay." });
    return;
  }

  const lookup = findStudent(payload.registrationNumber, payload.name);
  if (lookup.status !== "ok") {
    sendJson(response, lookup.status === "mismatch" ? 409 : 404, {
      error:
        lookup.status === "mismatch"
          ? "Those details no longer match the student record. Start again from your registration number."
          : "We couldn’t find that student record. Start again from your registration number."
    });
    return;
  }

  const issue = issuesById.get(String(payload.issueId || ""));
  if (!issue) {
    sendJson(response, 400, { error: "Choose a valid portal issue." });
    return;
  }
  if (issue.fee <= 0) {
    sendJson(response, 400, { error: "This issue does not require payment." });
    return;
  }

  try {
    const { payment, account } = await createPayment({
      student: lookup.student,
      issue,
      method,
      origin: siteOrigin(request)
    });

    sendJson(response, 200, {
      payment: {
        reference: payment.reference,
        amount: payment.amount,
        amountLabel: formatNaira(payment.amount),
        method: payment.method,
        status: payment.status,
        rrr: payment.rrr || null,
        checkoutUrl: payment.checkoutUrl || null,
        provider: payment.provider
      },
      account: account || null,
      transferNote:
        method === "transfer"
          ? "Transfer the exact amount, then upload your receipt below. The desk verifies every transfer before work starts."
          : null
    });
  } catch (error) {
    console.error("[portal] Could not start payment:", error.message);
    // A misconfigured gateway is not "unreachable" — say what is wrong.
    if (error.status) {
      sendJson(response, error.status, { error: error.message, onsite: Boolean(error.onsite) });
      return;
    }
    sendJson(response, 502, {
      error: "The payment service could not be reached. Please try the transfer option, or try again shortly."
    });
  }
}

function handlePortalPaymentStatus(request, response, reference) {
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
    return;
  }
  const payment = payments.get(reference);
  if (!payment) {
    sendJson(response, 404, { error: "That payment reference was not found." });
    return;
  }

  refreshPaymentStatus(payment)
    .catch(() => payment)
    .then((current) => {
      sendJson(response, 200, {
        payment: {
          reference: current.reference,
          amount: current.amount,
          amountLabel: formatNaira(current.amount),
          method: current.method,
          status: current.status,
          rrr: current.rrr || null,
          paidAt: current.paidAt || null,
          provider: current.provider,
          issueId: current.issueId,
          issueLabel: current.issueLabel,
          registrationNumber: current.registrationNumber,
          student: current.student
        }
      });
    });
}

function paymentSatisfied(ticketPayment, issue) {
  if (issue.fee <= 0) return { ok: true, status: "not-required" };
  if (!ticketPayment) return { ok: false, error: "This issue requires payment before it can be submitted." };
  if (ticketPayment.issueId !== issue.id) {
    return { ok: false, error: "That payment was made for a different issue. Start the payment again." };
  }
  if (ticketPayment.status === "paid") return { ok: true, status: "paid" };
  if (
    ticketPayment.method === "transfer" &&
    (ticketPayment.status === "awaiting-transfer" || ticketPayment.status === "receipt-submitted")
  ) {
    return { ok: true, status: "receipt-submitted" };
  }
  return { ok: false, error: "That payment has not been completed yet." };
}

async function handlePortalTicketCreate(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response, lookupLimiter, "ticket")) return;

  let payload;
  try {
    payload = await readPortalBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const lookup = findStudent(payload.registrationNumber, payload.name);
  if (lookup.status !== "ok") {
    sendJson(response, 404, { error: "We couldn’t match those details to a student record. Start again from step one." });
    return;
  }

  const issue = issuesById.get(String(payload.issueId || ""));
  if (!issue) {
    sendJson(response, 400, { error: "Choose a valid portal issue." });
    return;
  }

  const description = typeof payload.description === "string" ? payload.description.trim() : "";
  if (description.length < 15) {
    sendJson(response, 400, {
      error: "Please describe the problem in a little more detail (at least 15 characters)."
    });
    return;
  }
  if (description.length > 3000) {
    sendJson(response, 400, { error: "That description is too long. Please keep it under 3000 characters." });
    return;
  }

  const payment = payload.paymentReference ? payments.get(String(payload.paymentReference)) : null;
  if (payment && payment.registrationNumber !== lookup.student.registrationNumber) {
    sendJson(response, 403, { error: "That payment belongs to a different student." });
    return;
  }

  const settlement = paymentSatisfied(payment, issue);
  if (!settlement.ok) {
    sendJson(response, 402, { error: settlement.error });
    return;
  }

  let receiptFile = null;
  if (issue.fee > 0 && payment && payment.method === "transfer") {
    if (!payload.receiptDataUrl) {
      sendJson(response, 400, { error: "Upload your transfer receipt so the desk can verify the payment." });
      return;
    }
  }

  const ticket = {
    id: nextTicketId(),
    // `status` is a ticket's own field; it is set once, below, with the rest of
    // its initial state. Declaring it here as well was a duplicate key.
    createdAt: new Date().toISOString(),
    student: {
      fullName: lookup.student.fullName,
      registrationNumber: lookup.student.registrationNumber,
      department: lookup.student.department,
      faculty: lookup.student.faculty,
      programme: lookup.student.programme,
      level: lookup.student.level,
      gender: lookup.student.gender,
      phone: lookup.student.phone,
      email: lookup.student.email
    },
    issue: {
      id: issue.id,
      label: issue.label,
      fee: issue.fee
    },
    payment: payment
      ? {
          reference: payment.reference,
          amount: payment.amount,
          method: payment.method,
          rrr: payment.rrr || null,
          // Carried onto the ticket so the desk can tell a demonstration
          // payment from money actually received.
          demo: Boolean(payment.demo),
          provider: payment.provider
        }
      : null,
    paymentStatus: settlement.status,
    description,
    receiptFile: null,
    // Filled in by staff when they respond (see /api/staff/tickets/:id/respond).
    status: "open",
    outcome: null,
    resolvedAt: null,
    summonedAt: null,
    note: "",
    messages: []
  };

  if (payload.receiptDataUrl) {
    receiptFile = saveReceipt(ticket.id, payload.receiptDataUrl);
    if (!receiptFile) {
      sendJson(response, 400, { error: "That receipt could not be read. Upload a JPG, PNG, WebP or PDF under 4 MB." });
      return;
    }
    ticket.receiptFile = path.relative(ROOT, receiptFile.filePath);
    ticket.receiptMime = receiptFile.mime;
  }

  if (payment && payment.method === "transfer" && payment.status !== "paid") {
    payment.status = "receipt-submitted";
    payment.ticketId = ticket.id;
    appendJsonLine(paymentsFile, payment);
  } else if (payment) {
    payment.ticketId = ticket.id;
    appendJsonLine(paymentsFile, payment);
  }

  persistTicket(ticket);
  console.log(`[portal] Ticket ${ticket.id} created for ${ticket.student.registrationNumber} (${issue.label})`);

  // Email the desk, then notify any staff dashboard that is open.
  const message = portalTicketMessage(ticket);
  deliver(message, { ticketId: ticket.id }).catch((error) =>
    console.error("[portal] Could not email the desk:", error.message)
  );

  notifyStaff();

  sendJson(response, 201, {
    ticket: {
      id: ticket.id,
      status: ticket.status,
      createdAt: ticket.createdAt,
      issueLabel: ticket.issue.label,
      feeLabel: formatNaira(ticket.issue.fee),
      paymentStatus: ticket.paymentStatus,
      payment: ticket.payment,
      studentEmail: ticket.student.email
    }
  });
}

/* --- Meetings: booking and availability ----------------------------------- */

function handleMeetingAvailability(request, response) {
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
    return;
  }

  const query = new URL(request.url, siteOrigin(request)).searchParams;
  const meetingType = query.get("type") === "outside" ? "outside" : "facility";
  const days = Math.min(Math.max(Number(query.get("days")) || 42, 1), 120);
  const from = isValidDateString(query.get("from")) && query.get("from") >= centerToday()
    ? query.get("from")
    : centerToday();

  sendJson(response, 200, meetingAvailability(meetingType, from, days));
}

async function handleMeetingCreate(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response)) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const error = validateMeetingBooking(payload);
  if (error) {
    sendJson(response, 400, { error });
    return;
  }

  const value = normalizePayload(payload);
  const block = MEETING_BLOCKS[value.meetingType];
  if (zoomRoomBusy(value.date, value.time)) {
    sendJson(response, 409, {
      code: "SLOT_TAKEN",
      error: `The ${slotLabel(value.time)} block on ${longDate(value.date)} was just taken. Please choose another time.`
    });
    return;
  }

  const meeting = {
    id: nextMeetingId(),
    status: "pending",
    createdAt: new Date().toISOString(),
    meetingType: value.meetingType,
    date: value.date,
    time: value.time,
    // Reserved when the officer accepts, never before.
    room: block.room,
    zoomRoom: block.room,
    zoomAccount: config.zoomAccount,
    zoomLink: "",
    zoomReservedAt: null,
    durationHours: 4,
    name: value.name.trim(),
    gender: value.gender,
    phone: value.phone.trim(),
    email: value.email.trim(),
    department: value.department.trim(),
    location: value.meetingType === "outside" ? value.location.trim() : "",
    description: value.description.trim(),
    note: "",
    decidedAt: null,
    emailedAt: null
  };

  persistMeeting(meeting);
  console.log(
    `[meetings] ${meeting.id} booked: ${meeting.meetingType} ${meeting.date} ${meeting.time} (${meeting.name})`
  );

  const delivered = await deliverAndDescribe(meetingDeskMessage(meeting), { meetingId: meeting.id });
  if (!delivered.channel) console.error("[meetings] Could not email the Innovation desk:", delivered.error);

  // The stream itself is not desk-authenticated, so it only carries a nudge.
  // Officers refetch through the cookie-protected endpoint to see the booking.
  notifyStaff();

  sendJson(response, 201, { meeting: meetingSummary(meeting), channel: delivered.channel });
}

/* --- Accepting and declining a booking ------------------------------------
 *
 * The officer works in the CMS, a different application. Two routes close the
 * gap without breaking the split:
 *
 *   POST /api/meetings/:id/decide   called by the CMS, authenticated with the
 *                                   shared INTERNAL_BRIDGE_TOKEN
 *   GET  /api/meetings/:id          read back by the CMS to show the outcome
 *
 * Accepting is the only place a Zoom meeting is created. It runs here because
 * this process holds the Zoom credentials and the mail transport; the CMS only
 * asks and reports what came back.
 */

/**
 * Compare two strings without letting the time taken reveal where they first
 * differ. Used for the bridge token, which is the only thing standing between
 * the CMS and the website's Zoom and mail credentials.
 */
function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return nodeCrypto.timingSafeEqual(left, right);
}

/** Is this call from the CMS, and may it act? Constant-time on the token. */
function bridgeAuthorised(request) {
  if (!config.bridgeToken) return false;
  const header = String(request.headers.authorization || "");
  if (!header.startsWith("Bearer ")) return false;
  return constantTimeEqual(header.slice(7), config.bridgeToken);
}

function findMeeting(id) {
  return meetings.find((entry) => entry.id === id) || null;
}

/**
 * Reserve the block and put the meeting on Zoom.
 *
 * The room is held even when Zoom refuses: the officer accepted the booking
 * and the client is coming. What must not happen is the client being told a
 * Zoom link exists when it does not, so a refusal is recorded on the booking
 * and returned to the caller to show.
 */
/**
 * Step 1 — the director approves.
 *
 * Every booking arrives as "pending" and lands in the director's dashboard.
 * Nothing reaches the Innovation Unit until the director has said yes, so a
 * unit officer never sees a request the Center has not agreed to host.
 *
 * Approving holds nothing and calls nothing: it only moves the request along.
 * The room is not reserved and Zoom is not touched. That happens when the unit
 * officer accepts, which is the decision that commits the Center.
 */
async function approveMeeting(meeting, { note = "", author = "cms" } = {}) {
  if (meeting.status === "approved") {
    return { ok: false, status: 409, error: "The director has already approved this request." };
  }
  if (meeting.status !== "pending") {
    return {
      ok: false,
      status: 409,
      error: `That booking is ${meeting.status}, so there is nothing to approve. Only a new request can be approved.`
    };
  }

  meeting.status = "approved";
  meeting.approvedAt = new Date().toISOString();
  meeting.approvedBy = author;
  if (note) meeting.approvalNote = note;
  persistMeeting(meeting);

  notifyStaff();
  console.log(`[meetings] ${meeting.id} approved by ${author} — sent to the Innovation Unit`);

  return {
    ok: true,
    meeting: meetingSummary(meeting),
    // Approval is silent by design: the client hears from the Center once the
    // meeting is actually arranged, not twice.
    emailed: false
  };
}

/**
 * Step 2 — the Innovation officer accepts, and Zoom is called.
 *
 * This is the only place a Zoom meeting is created. The link comes back to
 * this server and is stored on the booking; it is deliberately NOT sent to the
 * client yet. The officer decides when to send it, so a meeting can be
 * rearranged before the client ever sees a link.
 */
async function acceptMeeting(meeting, { officerNote = "", author = "cms" } = {}) {
  if (meeting.status === "accepted" || meeting.status === "sent") {
    return { ok: false, status: 409, error: "That booking has already been accepted." };
  }
  if (meeting.status === "pending") {
    return {
      ok: false,
      status: 409,
      error: "The director has not approved this request yet. It cannot be accepted until it reaches the Innovation Unit."
    };
  }
  if (meeting.status === "declined") {
    return { ok: false, status: 409, error: "That booking was declined." };
  }

  // Someone else may have taken this block while the request sat in the queue.
  if (zoomRoomBusy(meeting.date, meeting.time, meeting.id)) {
    return {
      ok: false,
      status: 409,
      error: `The ${slotLabel(meeting.time)} block on ${longDate(meeting.date)} is already taken by another booking. Ask the director to decline it, or ask the client for another time.`
    };
  }

  reserveZoomRoom(meeting);

  // Ask Zoom for a real meeting. A refusal is not fatal — it is reported.
  let zoom = { ok: false, reason: "" };
  if (zoomConfigured()) {
    zoom = await createZoomMeeting(meeting);
    if (zoom.ok && zoom.meeting) {
      meeting.zoomMeeting = zoom.meeting;
      meeting.zoomJoinUrl = zoom.meeting.joinUrl || "";
      meeting.zoomError = "";
    } else {
      meeting.zoomError = zoom.reason || "Zoom did not create the meeting.";
    }
  } else {
    meeting.zoomError = zoomStatus().reason;
  }
  meeting.zoomLink = meeting.zoomJoinUrl || zoomJoinLink(meeting) || "";

  meeting.status = "accepted";
  meeting.acceptedAt = new Date().toISOString();
  meeting.acceptedBy = author;
  meeting.decidedAt = meeting.decidedAt || new Date().toISOString();
  meeting.decidedBy = author;
  if (officerNote) meeting.note = officerNote;
  persistMeeting(meeting);

  const summary = meetingSummary(meeting);
  notifyStaff();
  console.log(
    `[meetings] ${meeting.id} accepted by ${author} — zoom ${summary.zoomStatus}${
      summary.zoomMeetingId ? ` ${summary.zoomMeetingId}` : ""
    } — link held until sent`
  );

  return {
    ok: true,
    meeting: summary,
    zoom: { configured: zoomConfigured(), created: summary.zoomStatus === "created", error: meeting.zoomError || "" },
    // Nothing has gone to the client yet. The officer presses Send.
    emailed: false,
    awaitingSend: Boolean(summary.zoomLink)
  };
}

/**
 * Step 3 — the officer sends the link to the client.
 *
 * The Zoom link already exists; this is the deliberate act of releasing it.
 * Until Send is pressed the client has been told their request is being
 * arranged but has no link, which is what lets the Center move a meeting
 * without contradicting itself.
 */
async function sendMeetingLink(meeting, { note = "", author = "cms" } = {}) {
  if (meeting.status === "sent") {
    return { ok: false, status: 409, error: "The link has already been sent for this booking." };
  }
  if (meeting.status !== "accepted") {
    return {
      ok: false,
      status: 409,
      error: `That booking is ${meeting.status}. Accept it first so Zoom creates the link, then send it.`
    };
  }
  if (!meeting.zoomLink) {
    return {
      ok: false,
      status: 409,
      error:
        "There is no Zoom link to send. Zoom did not create the meeting" +
        (meeting.zoomError ? `: ${meeting.zoomError}` : ".") +
        " Fix the Zoom problem and accept the booking again."
    };
  }

  const delivered = await deliverAndDescribe(
    meetingLinkMessage(meeting, note),
    { meetingId: meeting.id },
    meeting.email
  );

  if (!delivered.channel) {
    // Leave the booking accepted: the link exists and the officer must be able
    // to try again without losing the Zoom meeting.
    return {
      ok: false,
      status: 502,
      error: `The link could not be emailed: ${delivered.error || "no delivery channel available"}. The booking is still accepted, so try Send again once email is working.`
    };
  }

  meeting.status = "sent";
  meeting.sentAt = new Date().toISOString();
  meeting.sentBy = author;
  meeting.emailedAt = meeting.sentAt;
  if (note) meeting.sendNote = note;
  persistMeeting(meeting);

  notifyStaff();
  console.log(`[meetings] ${meeting.id} link sent to ${meeting.email} by ${author}`);

  return { ok: true, meeting: meetingSummary(meeting), emailed: true, emailError: "" };
}

/**
 * Decline at any stage.
 *
 * A booking can be turned down before or after approval, and an accepted one
 * can be released — which must cancel the Zoom meeting, or the client keeps a
 * link to a room nobody will open.
 */
async function declineMeeting(meeting, { reason = "", notify = true, author = "cms" } = {}) {
  if (meeting.status === "declined") {
    return { ok: false, status: 409, error: "That booking has already been declined." };
  }

  // Declining an accepted (or already sent) booking means the meeting is off:
  // the Zoom meeting must go with it, or the client keeps a link to a room
  // nobody will open.
  const wasAccepted = meeting.status === "accepted" || meeting.status === "sent";
  let zoomCancelled = null;
  if (wasAccepted) {
    const zoomId = meeting.zoomMeeting && meeting.zoomMeeting.id;
    if (zoomId) {
      const result = await deleteZoomMeeting(zoomId);
      zoomCancelled = result.ok;
      if (!result.ok && !result.skipped) {
        console.error(`[meetings] ${meeting.id} zoom meeting ${zoomId} could not be cancelled: ${result.reason}`);
        // Keep the id and say so on the record: the room is still live, and
        // somebody must cancel it by hand. Silence here is how a client ends up
        // holding a link to a room nobody will open.
        meeting.zoomUncancelled = {
          id: zoomId,
          reason: result.reason,
          at: new Date().toISOString()
        };
      }
    }
    meeting.zoomMeeting = null;
    meeting.zoomJoinUrl = "";
    meeting.zoomLink = "";
    meeting.zoomReservedAt = null;
    meeting.zoomCancelled = Boolean(zoomId) && zoomCancelled !== false;
  }

  meeting.status = "declined";
  meeting.decidedAt = new Date().toISOString();
  meeting.decidedBy = author;
  if (reason) meeting.note = reason;
  persistMeeting(meeting);

  const delivered = notify
    ? await deliverAndDescribe(meetingDecisionMessage(meeting, "declined", reason), { meetingId: meeting.id }, meeting.email)
    : { channel: null, error: "" };
  if (notify) {
    if (delivered.channel) meeting.emailedAt = new Date().toISOString();
    else console.error(`[meetings] ${meeting.id} declined but the client email failed:`, delivered.error);
    persistMeeting(meeting);
  }

  notifyStaff();
  console.log(`[meetings] ${meeting.id} declined by ${author} — block released`);

  return {
    ok: true,
    meeting: meetingSummary(meeting),
    emailed: Boolean(delivered.channel),
    emailError: delivered.error || "",
    cancelledZoom: zoomCancelled
  };
}

/** POST /api/meetings/:id/decide — { action: "accept" | "decline", note?, notify? } */
async function handleMeetingDecide(request, response, id) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!config.bridgeToken) {
    sendJson(response, 503, {
      code: "BRIDGE_CLOSED",
      error: "Booking decisions are switched off: INTERNAL_BRIDGE_TOKEN is not set in the website's .env."
    });
    return;
  }
  if (!bridgeAuthorised(request)) {
    sendJson(response, 401, { error: "Not authorised." });
    return;
  }

  const meeting = findMeeting(id);
  if (!meeting) {
    sendJson(response, 404, { error: "That booking was not found." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please send valid JSON." });
    return;
  }

  const action = String(body.action || "").toLowerCase();
  const note = String(body.note || "").slice(0, 2000).trim();
  const notify = body.notify !== false;
  const author = String(body.author || "cms").slice(0, 160);

  /*
   * The chain: pending -> approved (director) -> accepted (unit, creates Zoom)
   *               -> sent (unit presses Send, the client gets the link)
   * and "decline" from any of those, which cancels the Zoom meeting if one
   * exists.
   */
  let result;
  if (action === "approve") result = await approveMeeting(meeting, { note, author });
  else if (action === "accept") result = await acceptMeeting(meeting, { officerNote: note, author });
  else if (action === "send") result = await sendMeetingLink(meeting, { note, author });
  else if (action === "decline") result = await declineMeeting(meeting, { reason: note, notify, author });
  else {
    sendJson(response, 400, { error: 'Action must be "approve", "accept", "send" or "decline".' });
    return;
  }

  if (!result.ok) {
    sendJson(response, result.status || 400, { error: result.error });
    return;
  }
  sendJson(response, 200, result);
}

/** GET /api/meetings/:id — the booking as it stands, for the CMS to mirror. */
function handleMeetingRead(request, response, id) {
  if (!config.bridgeToken) {
    sendJson(response, 503, { code: "BRIDGE_CLOSED", error: "The booking bridge is switched off." });
    return;
  }
  if (!bridgeAuthorised(request)) {
    sendJson(response, 401, { error: "Not authorised." });
    return;
  }
  const meeting = findMeeting(id);
  if (!meeting) {
    sendJson(response, 404, { error: "That booking was not found." });
    return;
  }
  sendJson(response, 200, { meeting: meetingSummary(meeting) });
}

/* --- Demonstration checkout -----------------------------------------------
 * Reached only when demoPaymentsEnabled(): card payments are selected, no
 * OPay keys are configured, and the operator has not set PAYMENT_MODE=onsite.
 *
 * This page exists so the portal's four-step flow can be walked end to end in
 * front of an audience. It says what it is in three places — a banner at the
 * top, the button, and the payment record — and it contacts nobody. A real
 * checkout is never built here: OPay's hosted cashier is used whenever keys
 * are present.
 * ------------------------------------------------------------------------- */

function demoCheckoutPage(payment) {
  const issue = issuesById.get(payment.issueId);
  const amount = formatNaira(payment.amount);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Demo checkout — ${escapeHtmlServer(payment.reference)}</title>
    <style>
      :root { color-scheme: light; }
      * { box-sizing: border-box; }
      body {
        margin: 0; min-height: 100vh; display: grid; place-items: center;
        padding: 24px; background: #f4f3ef; color: #14150f;
        font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .card {
        width: min(520px, 100%); background: #fff; border: 1px solid #e2e0d8;
        border-radius: 18px; overflow: hidden; box-shadow: 0 18px 50px rgba(20, 21, 15, 0.10);
      }
      .demo-bar {
        display: flex; gap: 10px; align-items: flex-start;
        padding: 14px 20px; background: #ffe9c7; border-bottom: 1px solid #f3d49b;
        font-size: 0.8rem; line-height: 1.5; color: #6b4a06;
      }
      .demo-bar strong { display: block; letter-spacing: 0.08em; text-transform: uppercase; font-size: 0.7rem; }
      .body { padding: 26px 24px 24px; }
      h1 { margin: 0 0 4px; font-size: 1.35rem; letter-spacing: -0.02em; }
      .muted { margin: 0 0 20px; color: #62655a; font-size: 0.86rem; }
      dl { display: grid; grid-template-columns: 1fr 1fr; gap: 14px 18px; margin: 0 0 22px; }
      dt { font-size: 0.66rem; letter-spacing: 0.1em; text-transform: uppercase; color: #8a8d80; }
      dd { margin: 3px 0 0; font-size: 0.92rem; font-weight: 600; }
      .amount { font-size: 1.5rem; font-weight: 700; letter-spacing: -0.02em; }
      .actions { display: grid; gap: 10px; }
      button, a.button {
        display: block; width: 100%; padding: 13px 18px; border-radius: 10px;
        font: inherit; font-size: 0.92rem; font-weight: 600; text-align: center;
        text-decoration: none; cursor: pointer; border: 1px solid transparent;
      }
      .pay { background: #14150f; color: #fff; }
      .pay:hover { background: #2a2c22; }
      .cancel { background: #fff; color: #62655a; border-color: #ddd9cf; }
      .cancel:hover { background: #f7f6f2; }
      .foot { margin: 18px 0 0; font-size: 0.76rem; line-height: 1.55; color: #8a8d80; }
      @media (max-width: 420px) { dl { grid-template-columns: 1fr; } }
    </style>
  </head>
  <body>
    <main class="card">
      <div class="demo-bar">
        <span aria-hidden="true">●</span>
        <span>
          <strong>Demo checkout — no money moves</strong>
          This is a demonstration screen. No payment provider is contacted, no card
          details are collected, and nothing is charged. Paying here only marks the
          payment as settled so the portal flow can be shown end to end.
        </span>
      </div>
      <div class="body">
        <h1>Pay the service fee</h1>
        <p class="muted">${escapeHtmlServer(issue ? issue.label : "Portal service")}</p>

        <dl>
          <div><dt>Student</dt><dd>${escapeHtmlServer(payment.student.fullName)}</dd></div>
          <div><dt>Registration</dt><dd>${escapeHtmlServer(payment.registrationNumber)}</dd></div>
          <div><dt>Payment reference</dt><dd>${escapeHtmlServer(payment.reference)}</dd></div>
          <div><dt>Amount</dt><dd class="amount">${amount}</dd></div>
        </dl>

        <div class="actions">
          <form method="POST" action="/pay/${encodeURIComponent(payment.reference)}">
            <button class="pay" type="submit">Mark as paid (demo)</button>
          </form>
          <a class="button cancel" href="/?page=portal&payment=${encodeURIComponent(payment.reference)}">Cancel and go back</a>
        </div>

        <p class="foot">
          In the live system this screen is OPay’s hosted cashier, and a payment is
          only marked paid after OPay confirms it. With OPay keys configured this
          page is not reachable at all.
        </p>
      </div>
    </main>
  </body>
</html>`;
}

/** Small HTML escaper for the standalone checkout page (server-side). */
function escapeHtmlServer(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Serve the demo checkout, and settle the demo payment when its form posts. */
async function serveDemoCheckout(request, response, reference) {
  const payment = payments.get(reference);

  // The demo page only ever exists for a demo payment on a demo-mode server.
  if (!payment || payment.provider !== "demo" || !demoPaymentsEnabled()) {
    sendNotFound(request, response);
    return;
  }

  if (request.method === "POST") {
    if (payment.status !== "paid") {
      await confirmPayment(payment, { verifiedBy: "demo-checkout" });
      console.log(`[portal] Demo payment ${payment.reference} settled (${formatNaira(payment.amount)}) — no money moved`);
    }
    response.writeHead(303, {
      Location: `/?page=portal&payment=${encodeURIComponent(payment.reference)}`,
      ...SECURITY_HEADERS
    });
    response.end();
    return;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET, HEAD, POST" });
    return;
  }

  if (payment.status === "paid") {
    // Nothing to pay again — go straight back to the portal.
    response.writeHead(302, { Location: `/?page=portal&payment=${encodeURIComponent(reference)}` });
    response.end();
    return;
  }

  sendHtml(response, 200, demoCheckoutPage(payment));
}

/* --- Top-level router ----------------------------------------------------- */

/**
 * When the page is served from a different local port than the API (Live
 * Server, a `file://` page), the browser treats the call as cross-origin and
 * needs explicit permission. Echo the caller's origin back only when it has
 * already passed the origin check above. Nothing is relaxed in production.
 */
function applyCorsHeaders(request, response) {
  const origin = request.headers.origin;
  if (!origin) return;

  // A page opened from disk (file://) is an opaque origin and cannot be named
  // in Access-Control-Allow-Origin. It carries no cookie, so a wildcard is safe
  // here and still limited to development by isAllowedOrigin().
  if (origin === "null") {
    if (!isAllowedOrigin(request)) return;
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Vary", "Origin");
    return;
  }
  if (!isAllowedOrigin(request)) return;
  if (parseOrigin(origin)?.host === requestHostname(request)) return; // same origin

  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Credentials", "true");
  response.setHeader("Vary", "Origin");
}

const server = http.createServer(async (request, response) => {
  const startedAt = process.hrtime.bigint();

  response.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    console.log(`${request.method} ${request.url} ${response.statusCode} ${ms.toFixed(1)}ms`);
  });

  try {
    const pathname = safeDecodePathname(request.url || "/");
    if (pathname === null) {
      sendJson(response, 400, { error: "Invalid request path." });
      return;
    }

    if (pathname.startsWith("/api/")) {
      applyCorsHeaders(request, response);

      // Preflight for the cross-origin JSON POSTs described above.
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Desk-Session",
          "Access-Control-Max-Age": "600",
          ...SECURITY_HEADERS
        });
        response.end();
        return;
      }
    }

    if (pathname === "/api/health") {
      sendJson(response, 200, {
        status: "ok",
        service: "ict-innovation-center",
        emailDelivery: deliveryLabel(),
        database: db.dbLabel(),
        cardPayments: paymentConfigured(),
        demoPayments: demoPaymentsEnabled(),
        payments: describePayments(),
        moneyMoving: paymentConfigured() && !opayStatus().sandbox,
        tickets: tickets.length,
        uptimeSeconds: Math.round(process.uptime())
      });
      return;
    }

    if (pathname === "/api/portal/issues") {
      handlePortalIssues(request, response);
      return;
    }

    if (pathname === "/api/unit-requests/website" && request.method === "POST") {
      await handleUnitRequestCreate(request, response, "website");
      return;
    }

    if (pathname === "/api/unit-requests/webometrics" && request.method === "POST") {
      await handleUnitRequestCreate(request, response, "webometrics");
      return;
    }

    if (pathname === "/api/meetings/availability") {
      handleMeetingAvailability(request, response);
      return;
    }

    if (pathname === "/api/meetings") {
      await handleMeetingCreate(request, response);
      return;
    }

    // A single booking. `decide` is checked first: accept/decline is the one
    // that touches Zoom and the client's inbox.
    const meetingDecide = pathname.match(/^\/api\/meetings\/([^/]+)\/decide$/);
    if (meetingDecide) {
      await handleMeetingDecide(request, response, decodeURIComponent(meetingDecide[1]));
      return;
    }

    const meetingById = pathname.match(/^\/api\/meetings\/([^/]+)$/);
    if (meetingById && request.method === "GET") {
      handleMeetingRead(request, response, decodeURIComponent(meetingById[1]));
      return;
    }

    if (pathname === "/api/portal/students") {
      handleSampleRoster(request, response);
      return;
    }

    if (pathname === "/api/portal/lookup") {
      await handlePortalLookup(request, response);
      return;
    }

    /*
     * OPay's callback. Anyone can POST here, so nothing in the body is
     * trusted: the signature is checked, then the status is re-read from
     * OPay itself before a payment is marked paid. OPay retries until it gets
     * a 2xx, so this answers 200 even when the body is ignored.
     */
    if (pathname === "/api/payments/opay/callback") {
      if (request.method !== "POST") {
        sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
        return;
      }
      let payload = {};
      try {
        payload = await readJsonBody(request, 32 * 1024);
      } catch {
        payload = {};
      }

      const reference =
        (payload && payload.payload && payload.payload.reference) ||
        (payload && payload.reference) ||
        "";
      const signatureOk = opayCallbackSignatureValid(payload);
      const payment = reference ? payments.get(reference) : null;

      if (payment && signatureOk) {
        const bodyStatus = String((payload.payload && payload.payload.status) || "").toUpperCase();
        if (bodyStatus === "SUCCESS" || bodyStatus === "SUCCESSFUL") {
          // Confirm with OPay directly — the callback only tells us to look.
          try {
            if (await verifyOpayPayment(payment)) {
              await confirmPayment(payment, { verifiedBy: "opay-callback" });
              console.log(`[portal] OPay payment ${reference} confirmed by callback (${formatNaira(payment.amount)})`);
            }
          } catch (error) {
            console.error("[portal] OPay callback verification failed:", error.message);
          }
        }
      } else if (reference && !signatureOk) {
        console.warn(`[portal] Ignored an OPay callback with a bad signature for ${reference}`);
      }

      sendJson(response, 200, { received: true });
      return;
    }

    if (pathname === "/api/portal/payments") {
      await handlePortalPaymentCreate(request, response);
      return;
    }

    const paymentStatusMatch = pathname.match(/^\/api\/portal\/payments\/([A-Za-z0-9-]+)$/);
    if (paymentStatusMatch) {
      handlePortalPaymentStatus(request, response, paymentStatusMatch[1]);
      return;
    }

    if (pathname === "/api/portal/tickets") {
      await handlePortalTicketCreate(request, response);
      return;
    }

    if (pathname === "/api/service-requests" || pathname === "/api/meeting-requests") {
      await handleRequestEndpoint(request, response, pathname === "/api/meeting-requests" ? "meeting" : "service");
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(response, 404, { error: "Not found." });
      return;
    }

    // The demonstration checkout, reachable only in documented demo mode.
    const demoMatch = pathname.match(/^\/pay\/([A-Za-z0-9-]+)$/);
    if (demoMatch) {
      await serveDemoCheckout(request, response, demoMatch[1]);
      return;
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET, HEAD" });
      return;
    }

    serveStatic(request, response, pathname);
  } catch (error) {
    console.error("[app] unhandled error:", (error && error.stack) || error);
    if (!response.writableEnded) {
      sendJson(response, 500, { error: "Something went wrong. Please try again." });
    }
  }
});

// Keep-alive and header timeouts: cheap protection against slow clients.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.requestTimeout = 30_000;

server.listen(config.port, config.host, () => {
  const shownHost = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host;
  const origin = `http://${shownHost}:${config.port}`;

  console.log("");
  console.log("  ICT Innovation Center");
  console.log(`  → ${origin}`);
  console.log(`  → environment: ${config.nodeEnv}`);
  console.log(`  → database: ${db.dbLabel()}`);
  console.log(`  → request delivery: ${describeDelivery()}`);
  console.log(`  → portal payments: ${describePayments()}`);
  console.log(
    `  → student records: ${studentDirectory.source} (${studentRecords.size} students${
      studentRecordsAreSample ? ", SAMPLE — set STUDENT_RECORDS_FILE" : ""
    })`
  );
  console.log(
    `  → zoom account: ${config.zoomAccount} — ${
      zoomConfigured() ? "credentials present, checking with Zoom…" : "API not configured, bookings are recorded only"
    }`
  );
  console.log("");

  if (zoomConfigured()) {
    // Presence of three values is not the same as a working integration. Ask
    // Zoom for a token so the operator learns now, not when an officer presses
    // Accept in front of a client.
    zoomAccessToken()
      .then(() => {
        console.log("     Zoom answered: meetings will be created when a booking is accepted.");
        console.log("");
      })
      .catch((error) => {
        console.log(`     Zoom refused the credentials: ${error.message}`);
        console.log("     Bookings can still be accepted, but no meeting is created and no join link is sent.");
        console.log("");
      });
  }

  if (db.dbEnabled()) {
    // Check the database is really answering. It is async, so it prints a
    // moment after the rest of the banner. The content itself keeps coming
    // from index.html until it does.
    db.dbPing().then((ping) => {
      if (!ping.ok) {
        console.log(`     Database did not answer (${ping.reason}). Content is served from index.html as written.`);
        console.log("");
      }
    });
  } else {
    console.log("  → content: from index.html as written — no database configured");
    console.log("  → requests: saved to data/submissions/ — no database configured");
    console.log("");
  }

  if (!resendConfigured() && config.emailMode !== "file") {
    console.log("  Resend is not configured, so requests are saved to data/submissions/.");
    console.log("  Add RESEND_API_KEY and RESEND_FROM_EMAIL to .env to send them by email instead.");
    console.log("");
  }
});

function describePayments() {
  if (paymentConfigured()) {
    return opayStatus().sandbox ? "OPay — sandbox (no real money)" : "OPay — live card checkout";
  }
  if (demoPaymentsEnabled()) {
    return "demo checkout — no money moves (add OPay keys for live card payments)";
  }
  return "card checkout off — fees are collected onsite (PAYMENT_MODE=onsite)";
}

function describeDelivery() {
  if (config.emailMode === "file") return "local store (EMAIL_MODE=file)";
  if (config.emailMode === "emailjs") {
    return emailjsConfigured() ? "EmailJS (required)" : "EmailJS NOT configured — no email will be sent";
  }
  if (config.emailMode === "resend") return "Resend email (required)";
  if (emailjsConfigured()) return "EmailJS";
  return resendConfigured() ? "Resend email" : "local store (no email service configured)";
}

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${config.port} is already in use. Set PORT in .env or stop the other process.`);
    process.exit(1);
  }
  console.error("Server error:", error);
  process.exit(1);
});

function shutdown(signal) {
  console.log(`\n${signal} received — shutting down gracefully.`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

/*
 * A stray error in one request must never take the whole site down — during a
 * demonstration that would look like the server "disappearing". Log it loudly
 * and keep serving; every request handler already catches its own failures.
 */
process.on("uncaughtException", (error) => {
  if (error && error.code === "EADDRINUSE") {
    console.error(`Port ${config.port} is already in use. Set PORT in .env or stop the other process.`);
    process.exit(1);
  }
  console.error("[server] Uncaught error (still running):", error);
});
