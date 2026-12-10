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

async function createCmsUser({ email, name, role = "editor", password_hash }) {
  return insert("ict_cms_users", [
    { email: String(email).toLowerCase(), name: name || "", role, password_hash, active: true }
  ]);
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
  // users
  findCmsUserByEmail,
  findCmsUserById,
  createCmsUser,
  touchCmsUser,
  countCmsUsers
};
