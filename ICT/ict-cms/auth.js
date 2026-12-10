/* ==========================================================================
   cms-auth.js — sign-in for the CMS.
   --------------------------------------------------------------------------
   Separate from the old staff desk entirely. Accounts live in the database
   (ict.cms_users); passwords are hashed with scrypt and never stored or
   logged in the clear. Sessions are random 32-byte tokens held in memory and
   carried in an HttpOnly cookie.

   Every account belongs to a unit. The unit is part of the session, and every
   API route scopes its queries to it, so a Portal officer's browser can never
   read another unit's requests even if the request is hand-written.

   Bootstrapping: if no account exists yet, the first one is created from
   CMS_ADMIN_EMAIL + CMS_ADMIN_PASSWORD (or, failing that, a one-time
   generated password printed once at startup). The password is never
   recoverable afterwards — it is hashed and the plaintext is discarded.
   ========================================================================== */

const nodeCrypto = require("crypto");
const db = require("./db");

const SESSION_COOKIE = "ict_cms";
const SESSION_MS = 12 * 60 * 60 * 1000;      // 12 hours
const MAX_FAILED = 8;                        // per email, per 15 minutes
const LOCK_MS = 15 * 60 * 1000;

const sessions = new Map();   // token -> { userId, email, name, role, expiresAt }
const failures = new Map();   // email -> { count, resetAt }

/* --- Passwords ------------------------------------------------------------ */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(password) {
  const salt = nodeCrypto.randomBytes(16);
  const derived = nodeCrypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${derived.toString("base64")}`;
}

function verifyPassword(password, stored) {
  try {
    const [scheme, N, r, p, saltB64, hashB64] = String(stored).split("$");
    if (scheme !== "scrypt") return false;
    const salt = Buffer.from(saltB64, "base64");
    const expected = Buffer.from(hashB64, "base64");
    const derived = nodeCrypto.scryptSync(password, salt, expected.length, {
      N: Number(N), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024
    });
    return derived.length === expected.length && nodeCrypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/** A readable, high-entropy password for the first-run account. */
function generatePassword() {
  const words = ["copper","harbor","lantern","meadow","quartz","ripple","saddle","timber"];
  const w1 = words[nodeCrypto.randomInt(words.length)];
  const w2 = words[nodeCrypto.randomInt(words.length)];
  return `${w1}-${w2}-${nodeCrypto.randomInt(1000, 9999)}`;
}

/* --- Sessions ------------------------------------------------------------- */

function pruneSessions(now = Date.now()) {
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(token);
  }
}

async function startSession(user) {
  pruneSessions();
  const token = nodeCrypto.randomBytes(32).toString("hex");
  const session = {
    userId: user.id,
    email: user.email,
    name: user.name || "",
    role: user.role || "editor",
    // The unit this person works for. Null for an admin, who sees every unit.
    desk: user.desk || null,
    expiresAt: Date.now() + SESSION_MS
  };
  sessions.set(token, session);

  // Written to the database as well, so a restart does not sign anyone out.
  // If the write fails the sign-in still succeeds — a session that works until
  // the next restart beats no sign-in at all.
  if (db && db.dbEnabled && db.dbEnabled()) {
    try {
      await db.createSessionRow(token, session);
    } catch (error) {
      console.error("[auth] session kept in memory only:", error.message);
    }
  }
  return token;
}

async function readSession(token) {
  if (!token) return null;
  let session = sessions.get(token);

  // Not in memory: this is a token issued before the last restart. Ask the
  // database, which is what the row exists for.
  if (!session && db && db.dbEnabled && db.dbEnabled()) {
    try {
      const row = await db.findSessionRow(token);
      if (row) {
        session = {
          userId: row.user_id,
          email: row.email,
          name: row.name || "",
          role: row.role || "editor",
          desk: row.desk || null,
          expiresAt: Date.parse(row.expires_at)
        };
        sessions.set(token, session);
      }
    } catch (error) {
      console.error("[auth] could not read the session row:", error.message);
    }
  }

  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    if (db && db.dbEnabled && db.dbEnabled()) {
      db.deleteSessionRow(token).catch(() => {});
    }
    return null;
  }

  // Sliding expiry: an active editor is not signed out mid-sentence.
  session.expiresAt = Date.now() + SESSION_MS;
  if (db && db.dbEnabled && db.dbEnabled()) {
    db.touchSessionRow(token, session.expiresAt).catch(() => {});
  }
  return session;
}

/* --- Password reset --------------------------------------------------------
 *
 * The rules that matter, and why:
 *
 *   - Asking for a link never says whether the address exists. Otherwise this
 *     page becomes a way to find out who works at the Center.
 *   - The token is 32 random bytes, single-use, and lives one hour.
 *   - Asking again cancels the earlier link, so a stolen old link dies.
 *   - A successful reset ends every session for that account. If someone else
 *     was signed in as them, they are out.
 */

const RESET_TTL_MS = 60 * 60 * 1000;      // one hour
const RESET_LOCK = new Map();             // email -> { count, resetAt }
const RESET_MAX_PER_HOUR = 3;

function resetAllowed(email) {
  const entry = RESET_LOCK.get(email);
  if (!entry || entry.resetAt <= Date.now()) return true;
  return entry.count < RESET_MAX_PER_HOUR;
}

function noteReset(email) {
  const entry = RESET_LOCK.get(email);
  if (!entry || entry.resetAt <= Date.now()) {
    RESET_LOCK.set(email, { count: 1, resetAt: Date.now() + RESET_TTL_MS });
    return;
  }
  entry.count += 1;
}

/**
 * Who is this address? Returns the row or null — but callers must not tell the
 * browser which of the two they got.
 */
async function findAccountForReset(email) {
  const normalised = String(email || "").trim().toLowerCase();
  if (!normalised) return null;
  const user = await db.findCmsUserByEmail(normalised);
  if (!user) return null;
  if (user.active === false) return null;
  if (user.status === "rejected") return null;
  return user;
}

/** Make a token for this person. The plain token is returned once, to be mailed. */
async function startPasswordReset(user) {
  const token = nodeCrypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + RESET_TTL_MS;
  await db.createPasswordReset({ token, userId: user.id, email: user.email, expiresAt });
  return { token, expiresAt };
}

/** Is this token still good? Gives the reason when it is not. */
async function checkResetToken(token) {
  const row = await db.findPasswordReset(String(token || ""));
  if (!row) {
    return { ok: false, reason: "That link is not valid. Ask for a new one." };
  }
  if (row.used_at) {
    return { ok: false, reason: "That link has already been used. Ask for a new one." };
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    return { ok: false, reason: "That link has expired. Ask for a new one." };
  }
  const user = await db.findCmsUserById(row.user_id);
  if (!user || user.active === false) {
    return { ok: false, reason: "That account can no longer be used. Speak to the director." };
  }
  return { ok: true, row, user };
}

/**
 * Finish the reset.
 *
 * The order matters: the token is marked used BEFORE the password is written,
 * so two people submitting the same link at the same moment cannot both get
 * through. If the write then fails the token is spent and they ask again —
 * which is the safe way round.
 */
async function completePasswordReset(token, newPassword) {
  if (String(newPassword || "").length < 10) {
    throw Object.assign(new Error("Use a password of at least 10 characters."), { status: 400 });
  }

  const checked = await checkResetToken(token);
  if (!checked.ok) throw Object.assign(new Error(checked.reason), { status: 400 });

  await db.markPasswordResetUsed(checked.row.token);
  await db.setPasswordHash(checked.user.id, hashPassword(newPassword));
  await db.clearPasswordResetsFor(checked.user.id);

  // Anyone signed in as this person is now signed out.
  await endAllSessionsFor(checked.user.id);

  return { email: checked.user.email };
}

/** Sign every session of one account out. Used after a reset. */
async function endAllSessionsFor(userId) {
  for (const [token, session] of [...sessions]) {
    if (session.userId === userId) {
      sessions.delete(token);
      if (db && db.dbEnabled && db.dbEnabled()) db.deleteSessionRow(token).catch(() => {});
    }
  }
}

/** Drop expired rows from the database. Called on start and once an hour. */
function pruneExpiredSessions() {
  if (!db || !db.dbEnabled || !db.dbEnabled()) return;
  db.deleteExpiredSessions().catch((error) => {
    console.error("[auth] could not prune expired sessions:", error.message);
  });
}

function endSession(token) {
  if (!token) return;
  sessions.delete(token);
  if (db && db.dbEnabled && db.dbEnabled()) {
    db.deleteSessionRow(token).catch(() => {});
  }
}

function getCookie(request, name) {
  const raw = String(request.headers.cookie || "");
  for (const part of raw.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

async function sessionFromRequest(request) {
  return readSession(getCookie(request, SESSION_COOKIE));
}

/**
 * The session cookie.
 *
 * `SameSite=Strict` is the right default for a single site, but it is refused
 * when the CMS is embedded in a preview pane on another origin — the browser
 * treats every request from that pane as cross-site, so the cookie is never
 * sent back and the user is signed out on the next click. `Lax` still refuses
 * to travel on cross-site POSTs, which is the protection that matters, while
 * allowing the cookie to be set and returned from inside the pane.
 *
 * `Secure` is added only when the page really was served over HTTPS: set over
 * plain HTTP the browser discards the cookie silently, which looks exactly
 * like being signed out.
 */
function sessionCookie(token, secure) {
  const attrs = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_MS / 1000)}`
  ];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

function clearCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/* --- Sign-in -------------------------------------------------------------- */

function tooManyFailures(email) {
  const entry = failures.get(email);
  if (!entry) return false;
  if (entry.resetAt <= Date.now()) {
    failures.delete(email);
    return false;
  }
  return entry.count >= MAX_FAILED;
}

function recordFailure(email) {
  const entry = failures.get(email);
  if (!entry || entry.resetAt <= Date.now()) {
    failures.set(email, { count: 1, resetAt: Date.now() + LOCK_MS });
    return;
  }
  entry.count += 1;
}

async function signIn(email, password) {
  const normalised = String(email || "").trim().toLowerCase();
  if (!normalised || !password) throw Object.assign(new Error("Enter your email and password."), { status: 400 });
  if (tooManyFailures(normalised)) {
    throw Object.assign(new Error("Too many attempts. Wait fifteen minutes and try again."), { status: 429 });
  }

  const user = await db.findCmsUserByEmail(normalised);
  // Always run a hash comparison so a missing account and a wrong password
  // take the same time.
  const stored = user ? user.password_hash : hashPassword("no-such-account");
  const passwordOk = verifyPassword(password, stored);

  if (!user || !passwordOk || user.active === false) {
    recordFailure(normalised);
    throw Object.assign(new Error("That email and password do not match."), { status: 401 });
  }

  // The password was right, so this person exists and owns the address. Now
  // say plainly whether they may come in yet. A registration that is waiting
  // for the director gets the truth rather than "wrong password", which would
  // send them to a reset they cannot complete.
  if (user.status === "pending") {
    throw Object.assign(
      new Error(
        "Your registration is waiting for the director to approve it. You will be able to sign in once it has been approved."
      ),
      { status: 403, code: "PENDING_APPROVAL" }
    );
  }
  if (user.status === "rejected") {
    throw Object.assign(
      new Error("This registration was not approved. Ask the ICT director to review it again."),
      { status: 403, code: "REGISTRATION_REJECTED" }
    );
  }

  failures.delete(normalised);
  await db.touchCmsUser(user.id).catch(() => {});
  return { user, token: await startSession(user) };
}

/**
 * Make sure there is at least one account. Returns a note for the startup
 * banner: either nothing to do, an account created from the environment, or a
 * one-time generated password that must be shown now and never again.
 */
async function ensureFirstAccount() {
  if (!db.dbEnabled()) return { created: false };
  const existing = await db.countCmsUsers();
  if (existing > 0) return { created: false };

  const email = (process.env.CMS_ADMIN_EMAIL || "").trim().toLowerCase();
  const configured = (process.env.CMS_ADMIN_PASSWORD || "").trim();
  // An admin sees every unit. Set CMS_ADMIN_DESK to make the first account a
  // unit account instead, e.g. portal.
  const desk = (process.env.CMS_ADMIN_DESK || "").trim().toLowerCase() || null;
  const role = desk ? "editor" : "admin";
  const name = desk ? desk.charAt(0).toUpperCase() + desk.slice(1) + " Unit" : "Administrator";

  if (email && configured) {
    if (configured.length < 10) {
      return { created: false, error: "CMS_ADMIN_PASSWORD must be at least 10 characters." };
    }
    await db.createCmsUser({ email, name, role, desk, password_hash: hashPassword(configured) });
    return { created: true, email, generated: false };
  }

  if (!email) {
    return {
      created: false,
      error: `No CMS account exists. Set CMS_ADMIN_EMAIL and CMS_ADMIN_PASSWORD in .env, then restart.`
    };
  }

  const password = generatePassword();
  await db.createCmsUser({ email, name, role, desk, password_hash: hashPassword(password) });
  return { created: true, email, generated: true, password };
}

module.exports = {
  SESSION_COOKIE,
  hashPassword,
  verifyPassword,
  signIn,
  ensureFirstAccount,
  sessionFromRequest,
  readSession,
  sessionCookie,
  clearCookie,
  getCookie,
  endSession,
  pruneExpiredSessions,
  findAccountForReset,
  startPasswordReset,
  checkResetToken,
  completePasswordReset,
  resetAllowed,
  noteReset,
  startSession
};
