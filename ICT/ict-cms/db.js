/* ==========================================================================
   db.js — the site's only door to the database.
   --------------------------------------------------------------------------
   Everything the site stores lives in Postgres (Supabase). This module owns
   every read and write so the rest of the server never speaks HTTP to the
   database itself.

   Configuration (all optional — see README):

     SUPABASE_URL        https://<ref>.supabase.co
     SUPABASE_SECRET_KEY the service_role key. Server-side only. This key
                         bypasses row-level security, so it must never be
                         shipped to a browser.

   Design notes
   ------------
   * Tables live in the `ict` schema; `public.ict_*` views expose them to
     PostgREST. Row-level security is on and `anon` is revoked everywhere, so
     the only way in is this module with the secret key.
   * If SUPABASE_URL or the key is missing, `dbEnabled()` is false and the
     server falls back to its local JSON store. That keeps the site working
     with no configuration, and the banner always says which store is live.
   ========================================================================== */

const SUPABASE_TIMEOUT_MS = 12_000;

function dbConfig() {
  const url = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const key = (process.env.SUPABASE_SECRET_KEY || "").trim();
  return { url, key, configured: Boolean(url && key) };
}

/** True when a database is configured. */
function dbEnabled() {
  return dbConfig().configured;
}

/** One short, honest sentence about where data is being written. */
function dbLabel() {
  const { url, configured } = dbConfig();
  if (!configured) return "local JSON files (no database configured)";
  try {
    return `Postgres at ${new URL(url).host}`;
  } catch {
    return "Postgres (misconfigured URL)";
  }
}

class DbError extends Error {
  constructor(message, { status = 502, code = "", detail = "" } = {}) {
    super(message);
    this.name = "DbError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/**
 * One REST call. `path` is a table name or `table?query`, e.g.
 * `ict_requests?select=*&order=created_at.desc`.
 */
async function dbRequest(method, path, { body, prefer, headers } = {}) {
  const { url, key } = dbConfig();
  if (!url || !key) throw new DbError("No database is configured.", { status: 503, code: "NO_DB" });

  let response;
  try {
    response = await fetch(`${url}/rest/v1/${path}`, {
      method,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        ...(prefer ? { Prefer: prefer } : {}),
        ...(headers || {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS)
    });
  } catch (error) {
    // A timeout or DNS failure — never surfaced to a visitor as a stack trace.
    throw new DbError("The database could not be reached.", { status: 503, code: "UNREACHABLE", detail: error.message });
  }

  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const message = (parsed && (parsed.message || parsed.hint)) || `Database returned HTTP ${response.status}`;
    throw new DbError(message, {
      status: response.status === 404 ? 500 : 502,
      code: (parsed && parsed.code) || String(response.status),
      detail: message
    });
  }

  return parsed;
}

/* --- Generic helpers ------------------------------------------------------ */

const select = (table, query = "select=*") => dbRequest("GET", `${table}?${query}`);
const insert = (table, rows) =>
  dbRequest("POST", table, { body: Array.isArray(rows) ? rows : [rows], prefer: "return=representation" });
const update = (table, query, patch) =>
  dbRequest("PATCH", `${table}?${query}`, { body: patch, prefer: "return=representation" });
const remove = (table, query) => dbRequest("DELETE", `${table}?${query}`, { prefer: "return=representation" });

/** Escape a value for use inside a PostgREST `eq.`/`in.` filter. */
function q(value) {
  return encodeURIComponent(String(value));
}

/* --- Sessions -------------------------------------------------------------
 *
 * A session is a row, not an entry in the server's memory. Kept in memory, a
 * restart signed everybody out — invisible while developing, and fatal on a
 * host that restarts the process on every deploy or after a crash. The token is
 * the primary key; expiry is a column so old rows can be pruned.
 * ------------------------------------------------------------------------- */

async function createSessionRow(token, session) {
  return insert("ict_cms_sessions", [
    {
      token,
      user_id: session.userId,
      email: session.email,
      name: session.name || "",
      role: session.role || "editor",
      desk: session.desk || null,
      expires_at: new Date(session.expiresAt).toISOString()
    }
  ]);
}

async function findSessionRow(token) {
  const rows = await select("ict_cms_sessions", `select=*&token=eq.${q(token)}&limit=1`);
  return rows && rows[0] ? rows[0] : null;
}

async function touchSessionRow(token, expiresAt) {
  return update("ict_cms_sessions", `token=eq.${q(token)}`, {
    expires_at: new Date(expiresAt).toISOString()
  });
}

/**
 * Remove every session row that has expired.
 *
 * Sign-out deletes its own row, but a closed tab, a cleared browser or a
 * crashed page leaves one behind. Nothing collected them, so the table grew
 * by one row per sign-in for ever. The CMS calls this once at startup and
 * once an hour.
 */
/* --- Password resets ------------------------------------------------------ */

/**
 * Store a reset token.
 *
 * Only the token itself is stored — it is a random 32-byte value, so it is not
 * a secret in the way a password is, and it is single-use with a short life.
 * Every attempt deletes the person's earlier tokens first, so a link mailed
 * yesterday stops working the moment they ask for a new one.
 */
async function createPasswordReset({ token, userId, email, expiresAt }) {
  await remove("ict_password_resets", `user_id=eq.${q(userId)}`);
  return insert("ict_password_resets", [
    { token, user_id: userId, email: email, expires_at: new Date(expiresAt).toISOString() }
  ]);
}

async function findPasswordReset(token) {
  const rows = await select("ict_password_resets", `select=*&token=eq.${q(token)}&limit=1`);
  return rows && rows[0] ? rows[0] : null;
}

async function markPasswordResetUsed(token) {
  return update("ict_password_resets", `token=eq.${q(token)}`, { used_at: new Date().toISOString() });
}

async function clearPasswordResetsFor(userId) {
  return remove("ict_password_resets", `user_id=eq.${q(userId)}`);
}

/** Drop tokens that can no longer be used. Called with the session prune. */
async function deleteDeadPasswordResets() {
  const now = new Date().toISOString();
  await remove("ict_password_resets", `expires_at=lt.${now}`);
  // A used token is dead the moment it is used; keep it a day for the record.
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  return remove("ict_password_resets", `used_at=lt.${dayAgo}`);
}

/** Set a new password hash and stamp when it changed. */
async function setPasswordHash(userId, passwordHash) {
  return update("ict_cms_users", `id=eq.${q(userId)}`, {
    password_hash: passwordHash,
    password_changed_at: new Date().toISOString()
  });
}

async function deleteExpiredSessions() {
  return remove("ict_cms_sessions", `expires_at=lt.${new Date().toISOString()}`);
}

async function deleteSessionRow(token) {
  return remove("ict_cms_sessions", `token=eq.${q(token)}`);
}

async function pruneSessionRows() {
  return remove("ict_cms_sessions", `expires_at=lt.${q(new Date().toISOString())}`);
}

/* --- Content -------------------------------------------------------------- */

async function listContent() {
  return select("ict_content", "select=*&order=page.asc,key.asc");
}

async function listPublishedContent() {
  return select("ict_content", "select=key,page,value,value_json&published=eq.true");
}

async function upsertContent(block, author = "system") {
  return dbRequest("POST", "ict_content", {
    body: [
      {
        key: block.key,
        page: block.page,
        label: block.label,
        hint: block.hint || "",
        kind: block.kind || "text",
        value: block.value ?? "",
        value_json: block.value_json ?? null,
        published: block.published !== false,
        updated_at: new Date().toISOString(),
        updated_by: author
      }
    ],
    prefer: "resolution=merge-duplicates,return=representation"
  });
}

async function patchContent(key, patch) {
  return update("ict_content", `key=eq.${q(key)}`, { ...patch, updated_at: new Date().toISOString() });
}

async function deleteContent(key) {
  return remove("ict_content", `key=eq.${q(key)}`);
}

/* --- Collections ---------------------------------------------------------- */

const listUnits = () => select("ict_units", "select=*&order=sort_order.asc");
const listServices = () => select("ict_services", "select=*&order=sort_order.asc");
const listCourses = () => select("ict_training_courses", "select=*&order=sort_order.asc");

async function upsertUnit(unit) {
  return dbRequest("POST", "ict_units", {
    body: [{ ...unit, updated_at: new Date().toISOString() }],
    prefer: "resolution=merge-duplicates,return=representation"
  });
}
async function upsertService(service) {
  return dbRequest("POST", "ict_services", {
    body: [{ ...service, updated_at: new Date().toISOString() }],
    prefer: "resolution=merge-duplicates,return=representation"
  });
}
async function upsertCourse(course) {
  return dbRequest("POST", "ict_training_courses", {
    body: [{ ...course, updated_at: new Date().toISOString() }],
    prefer: "resolution=merge-duplicates,return=representation"
  });
}

const deleteUnit = (id) => remove("ict_units", `id=eq.${q(id)}`);
const deleteService = (id) => remove("ict_services", `id=eq.${q(id)}`);
const deleteCourse = (id) => remove("ict_training_courses", `id=eq.${q(id)}`);

/* --- Requests ------------------------------------------------------------- */

/**
 * Save a request. `request` is the whole record the site already builds
 * (ticket, booking or unit request); its id is the primary key.
 */
async function saveRequest({ id, kind, desk, status = "new", payload = {}, note = "", author = "system" }) {
  return dbRequest("POST", "ict_requests", {
    body: [{ id, kind, desk, status, payload, note, author, updated_at: new Date().toISOString() }],
    prefer: "resolution=merge-duplicates,return=representation"
  });
}

async function listRequests({ desk, status, limit = 500 } = {}) {
  const filters = ["select=*", `order=created_at.desc`, `limit=${Number(limit)}`];
  if (desk) filters.push(`desk=eq.${q(desk)}`);
  if (status) filters.push(`status=eq.${q(status)}`);
  return select("ict_requests", filters.join("&"));
}

async function getRequest(id) {
  const rows = await select("ict_requests", `select=*&id=eq.${q(id)}&limit=1`);
  return rows && rows[0] ? rows[0] : null;
}

async function patchRequest(id, patch) {
  return update("ict_requests", `id=eq.${q(id)}`, { ...patch, updated_at: new Date().toISOString() });
}

async function deleteRequest(id) {
  return dbRequest("DELETE", `ict_requests?id=eq.${q(id)}`);
}

async function addRequestEvent({ requestId, kind, detail = "", author = "system" }) {
  return insert("ict_request_events", [{ request_id: requestId, kind, detail, author }]);
}

async function listRequestEvents(requestId) {
  return select("ict_request_events", `select=*&request_id=eq.${q(requestId)}&order=at.asc`);
}

/** Counts per desk, for the CMS overview. */
/**
 * How many `new` meeting bookings each unit must NOT be shown.
 *
 * The queue hides unapproved bookings from unit officers; a summary that
 * counted them would advertise a number the officer could never resolve.
 */
async function unapprovedMeetingCounts() {
  const rows = await select(
    "ict_requests",
    "select=desk&kind=eq.meeting-booking&status=eq.new"
  );
  const counts = {};
  for (const row of rows || []) {
    counts[row.desk] = (counts[row.desk] || 0) + 1;
  }
  return counts;
}

async function requestCounts() {
  const rows = await select("ict_requests", "select=desk,status");
  const counts = {};
  for (const row of rows || []) {
    counts[row.desk] = counts[row.desk] || {};
    counts[row.desk][row.status] = (counts[row.desk][row.status] || 0) + 1;
  }
  return counts;
}

/* --- CMS users ------------------------------------------------------------ */

async function findCmsUserByEmail(email) {
  const rows = await select("ict_cms_users", `select=*&email=eq.${q(String(email).toLowerCase())}&limit=1`);
  return rows && rows[0] ? rows[0] : null;
}

async function findCmsUserById(id) {
  const rows = await select("ict_cms_users", `select=*&id=eq.${q(id)}&limit=1`);
  return rows && rows[0] ? rows[0] : null;
}

async function createCmsUser({
  email,
  name,
  role = "editor",
  desk = null,
  password_hash,
  status = "active",
  requested_desk = null,
  requested_role = null
}) {
  return insert("ict_cms_users", [
    {
      email: String(email).toLowerCase(),
      name: name || "",
      role,
      desk,
      password_hash,
      // `active` is the old on/off switch and is still honoured on sign-in.
      // `status` is the one the product uses now: a person registers as
      // `pending`, and only signing in is blocked until the director says yes.
      active: true,
      status,
      requested_desk,
      requested_role
    }
  ]);
}

/** Every editor account, without the password hashes. */
async function listCmsUsers() {
  return select(
    "ict_cms_users",
    "select=id,email,name,role,desk,active,status,requested_desk,requested_role,last_seen_at,created_at&order=created_at.asc"
  );
}

/** Accounts waiting for the director. */
async function listPendingUsers() {
  return select(
    "ict_cms_users",
    "select=id,email,name,role,desk,status,requested_desk,requested_role,created_at&status=eq.pending&order=created_at.asc"
  );
}

/**
 * Is this address free?
 *
 * A rejected registration keeps its row so the same person cannot re-register
 * with it, but the director may delete that row and let them try again.
 */
async function emailIsTaken(email) {
  const rows = await select("ict_cms_users", `select=id&email=eq.${q(String(email).toLowerCase())}&limit=1`);
  return Boolean(rows && rows.length);
}

/** Approve a registration: it becomes a normal account on the unit asked for. */
async function approveCmsUser(id, { desk, role, reviewer }) {
  return update("ict_cms_users", `id=eq.${q(id)}`, {
    status: "active",
    desk: desk || null,
    role,
    reviewed_by: reviewer || "",
    reviewed_at: new Date().toISOString()
  });
}

/** Refuse a registration, keeping the row so the email stays used. */
async function rejectCmsUser(id, reviewer) {
  return update("ict_cms_users", `id=eq.${q(id)}`, {
    status: "rejected",
    reviewed_by: reviewer || "",
    reviewed_at: new Date().toISOString()
  });
}

async function updateCmsUser(id, patch) {
  return update("ict_cms_users", `id=eq.${q(id)}`, patch);
}

async function deleteCmsUser(id) {
  return remove("ict_cms_users", `id=eq.${q(id)}`);
}

async function touchCmsUser(id) {
  return update("ict_cms_users", `id=eq.${q(id)}`, { last_seen_at: new Date().toISOString() });
}

async function countCmsUsers() {
  const rows = await select("ict_cms_users", "select=id");
  return (rows || []).length;
}

/**
 * Check the database is actually answering, for the health endpoint and the
 * startup banner. Never throws.
 */
async function dbPing() {
  if (!dbEnabled()) return { ok: false, reason: "No database is configured." };
  try {
    await select("ict_content", "select=key&limit=1");
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

module.exports = {
  // sessions
  createSessionRow,
  findSessionRow,
  touchSessionRow,
  deleteSessionRow,
  deleteExpiredSessions,
  createPasswordReset,
  findPasswordReset,
  markPasswordResetUsed,
  clearPasswordResetsFor,
  deleteDeadPasswordResets,
  setPasswordHash,
  pruneSessionRows,
  DbError,
  dbEnabled,
  dbLabel,
  dbPing,
  dbConfig,
  // content
  listContent,
  listPublishedContent,
  upsertContent,
  patchContent,
  deleteContent,
  // collections
  listUnits,
  listServices,
  listCourses,
  upsertUnit,
  upsertService,
  upsertCourse,
  deleteUnit,
  deleteService,
  deleteCourse,
  // requests
  saveRequest,
  listRequests,
  getRequest,
  patchRequest,
  deleteRequest,
  addRequestEvent,
  listRequestEvents,
  requestCounts,
  unapprovedMeetingCounts,
  // users
  findCmsUserByEmail,
  findCmsUserById,
  createCmsUser,
  listCmsUsers,
  listPendingUsers,
  emailIsTaken,
  approveCmsUser,
  rejectCmsUser,
  updateCmsUser,
  deleteCmsUser,
  touchCmsUser,
  countCmsUsers
};
