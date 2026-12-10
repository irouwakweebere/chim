/* ==========================================================================
   api.js — the CMS's whole back end.
   --------------------------------------------------------------------------
   Two jobs, both against the database through db.js:

     1. CONTENT   — edit every word of the public site: hero, units, services,
                    training courses, contact details, footer.
     2. REQUESTS  — the queue of everything visitors submit (portal tickets,
                    meeting bookings, unit requests) with status changes,
                    internal notes and a full event trail.

   The pages are served by server.js; this file only answers /api/*.

     POST /api/session         sign in          DELETE  sign out
     GET  /api/session         who am I, and is the database up

     GET  /api/content         every block
     PUT  /api/content/:key    update one block

     GET  /api/collections     units, services and courses together
     GET/PUT  /api/units/:id   one unit
     GET/PUT  /api/courses/:id one course

     GET  /api/requests        the queue, filtered by desk and status
     GET  /api/requests/:id    one request + its history
     PATCH /api/requests/:id   status / note
     GET  /api/overview        counts for the dashboard
   ========================================================================== */

const db = require("./db");
const auth = require("./auth");
const bridge = require("./bridge");
const mail = require("./mail");

const MAX_JSON = 64 * 1024;
const ALLOWED_ROLES = new Set(["admin", "editor"]);

/* --- Small helpers -------------------------------------------------------- */

function json(response, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    // Set by server.js for a request that arrived from a sandboxed pane, whose
    // opaque origin needs telling before the browser will let the page read
    // this answer. Empty for ordinary same-origin traffic.
    ...(response.corsHeaders || {}),
    ...headers
  });
  response.end(payload);
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_JSON) throw Object.assign(new Error("That request is too large."), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Please send valid JSON."), { status: 400 });
  }
}

const str = (value, max = 4000) => String(value ?? "").slice(0, max);

function requireString(value, field, max = 4000) {
  const text = str(value, max).trim();
  if (!text) throw Object.assign(new Error(`${field} is required.`), { status: 400 });
  return text;
}

function validKey(value) {
  const key = String(value || "").trim();
  if (!/^[a-z0-9]+(\.[a-z0-9_]+)+$/i.test(key) || key.length > 80) {
    throw Object.assign(new Error("Keys look like hero.title or training.heading."), { status: 400 });
  }
  return key;
}

function validId(value, field) {
  const id = String(value || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(id)) {
    throw Object.assign(new Error(`${field} must be lowercase letters, numbers, - or _.`), { status: 400 });
  }
  return id;
}

const toKobo = (naira) => Math.round(Number(naira || 0) * 100);
const fromKobo = (kobo) => Math.round(Number(kobo || 0)) / 100;

function isSecure(request) {
  return String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
}

/* --- Guard ---------------------------------------------------------------- */

/**
 * Every /cms/api route except sign-in needs a live session. Returns the
 * session, or writes the error and returns null.
 */
/**
 * The session for this request: from the cookie, or from an
 * `Authorization: Bearer <token>` header.
 *
 * The header exists for one real case. When the CMS runs inside a preview pane
 * the browser refuses to store cookies for it — not "does not send", refuses to
 * store — so a cookie-only session can never work there. Sign-in hands the
 * token to the page as well, and the page keeps it and presents it as a header.
 * Cookies remain the primary path: they are HttpOnly, so a script on the page
 * cannot read them.
 */
function bearerToken(request) {
  // `X-CMS-Session` is the header the client actually sends. It is deliberately
  // NOT `Authorization: Bearer`: a preview pane is served through a proxy that
  // uses that exact header for its own access token, and the proxy consumes it.
  // The request the CMS receives has no Authorization at all, so every call
  // after sign-in answered 401 and the page said "your session has ended" while
  // the session was perfectly alive. A header nothing else claims cannot be
  // swallowed that way.
  const own = String(request.headers["x-cms-session"] || "").trim();
  if (own) return own;

  // Keep accepting Bearer for a bearer-authenticated client (a script, curl)
  // and for any tab that signed in before this changed.
  const header = String(request.headers.authorization || "");
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

async function requireSession(request, response) {
  if (!db.dbEnabled()) {
    json(response, 503, {
      error: "No database is configured, so the CMS cannot sign anyone in.",
      hint: "Set SUPABASE_URL and SUPABASE_SECRET_KEY in .env, then restart the server."
    });
    return null;
  }
  const token = bearerToken(request);
  const session = token
    ? await auth.readSession(token)
    : await auth.sessionFromRequest(request);
  if (!session && token) {
    json(response, 401, { error: "Sign in to continue." });
    return null;
  }
  if (!session) {
    json(response, 401, { error: "Sign in to continue." });
    return null;
  }
  return session;
}

function requireAdmin(session) {
  if (session.role !== "admin") {
    throw Object.assign(new Error("Only an admin can do that."), { status: 403 });
  }
}

/**
 * Every account belongs to a unit. This is the single place that decides what
 * a signed-in person may touch:
 *
 *   admin   — every unit, and the site content
 *   editor  — their own unit's requests, and nothing else
 *
 * It is enforced on the server for every route, so a hand-written request from
 * a Portal officer's browser cannot read another unit's queue.
 */
function isAdmin(session) {
  return session.role === "admin";
}

/** The desk a request is being asked for, checked against the session. */
function deskFor(session, requested) {
  if (isAdmin(session)) {
    const desk = String(requested || "").trim();
    return desk || null; // null means "every desk"
  }
  if (!session.desk) {
    throw Object.assign(
      new Error("Your account is not attached to a unit. Ask an admin to set one."),
      { status: 403 }
    );
  }
  const asked = String(requested || "").trim();
  if (asked && asked !== session.desk) {
    throw Object.assign(new Error("You can only see your own unit's requests."), { status: 403 });
  }
  return session.desk;
}

/** May this session see a request belonging to `desk`? */
function canReachDesk(session, desk) {
  if (isAdmin(session)) return true;
  return Boolean(session.desk) && session.desk === desk;
}

/**
 * Content belongs to the whole site, so editing it is an admin job. A unit
 * officer reads it (to see what the site says) but does not rewrite it.
 */
function requireContentEditor(session) {
  requireAdmin(session);
}

/** What the browser is allowed to know about an account. */
function describeUser(user) {
  return {
    email: user.email,
    name: user.name,
    role: user.role,
    // The unit this person answers for; null for an admin, who covers them all.
    desk: user.desk || null,
    admin: (user.role || "editor") === "admin",
    // What the page should land on. Decided here, on the server, so the
    // browser never has to guess which queue belongs to whom.
    landing: (user.role || "editor") === "admin" ? "approvals" : "requests"
  };
}

/* --- Content -------------------------------------------------------------- */

async function listContent(response) {
  const blocks = await db.listContent();
  json(response, 200, {
    blocks: blocks.map((block) => ({
      key: block.key,
      page: block.page,
      label: block.label,
      hint: block.hint,
      kind: block.kind,
      value: block.value,
      published: block.published,
      updatedAt: block.updated_at,
      updatedBy: block.updated_by
    }))
  });
}

async function saveContent(request, response, session, key) {
  requireContentEditor(session);
  const body = await readJson(request);
  const patch = {};
  if (body.value !== undefined) patch.value = str(body.value, 20_000);
  if (body.label !== undefined) patch.label = requireString(body.label, "Label", 200);
  if (body.hint !== undefined) patch.hint = str(body.hint, 400);
  if (body.page !== undefined) patch.page = requireString(body.page, "Page", 40).toLowerCase();
  if (body.kind !== undefined) patch.kind = ["text", "textarea", "richtext"].includes(body.kind) ? body.kind : "text";
  if (body.published !== undefined) patch.published = Boolean(body.published);
  if (!Object.keys(patch).length) throw Object.assign(new Error("Nothing to update."), { status: 400 });

  const current = key ? (await db.listContent()).find((block) => block.key === key) : null;
  if (key && !current) throw Object.assign(new Error("That content block no longer exists."), { status: 404 });

  const block = {
    key: key || validKey(body.key),
    page: patch.page || (current && current.page) || "global",
    label: patch.label || (current && current.label) || block_key_summary(key || body.key),
    hint: patch.hint ?? (current ? current.hint : ""),
    kind: patch.kind || (current && current.kind) || "text",
    value: patch.value ?? (current ? current.value : ""),
    published: patch.published ?? (current ? current.published : true)
  };

  if (key && !patch.value && !patch.label && !patch.page && !patch.kind && patch.published === undefined) {
    throw Object.assign(new Error("Nothing to update."), { status: 400 });
  }

  const rows = await db.upsertContent(block, session.email);
  contentChanged();
  json(response, 200, { block: rows[0], savedBy: session.email });
}

function block_key_summary(key) {
  return String(key || "Untitled").split(".").slice(-1)[0].replace(/[_-]/g, " ");
}

async function deleteContentBlock(response, session, key) {
  requireAdmin(session);
  await db.deleteContent(key);
  json(response, 200, { deleted: key });
}

/* --- Units, services, courses --------------------------------------------- */

async function listCollections(response) {
  const [units, services, courses] = await Promise.all([db.listUnits(), db.listServices(), db.listCourses()]);
  json(response, 200, {
    units: units.map((unit) => ({ ...unit, fee: null })),
    services: services.map((service) => ({ ...service, fee: fromKobo(service.fee_kobo) })),
    courses: courses.map((course) => ({ ...course, fee: fromKobo(course.fee_kobo) }))
  });
}

async function saveUnit(request, response, session, id) {
  requireContentEditor(session);
  const body = await readJson(request);
  const unitId = id || validId(body.id, "Unit id");
  const rows = await db.upsertUnit({
    id: unitId,
    name: requireString(body.name, "Unit name", 120),
    tagline: str(body.tagline, 300),
    description: str(body.description, 2000),
    sort_order: Number(body.sort_order ?? 0) || 0,
    published: body.published !== false
  });
  contentChanged();
  json(response, 200, { unit: rows[0] });
}

async function saveService(request, response, session, id) {
  requireContentEditor(session);
  const body = await readJson(request);
  const serviceId = id || validId(body.id, "Service id");
  const rows = await db.upsertService({
    id: serviceId,
    unit_id: body.unit_id ? validId(body.unit_id, "Unit id") : null,
    name: requireString(body.name, "Service name", 160),
    description: str(body.description, 2000),
    fee_kobo: toKobo(body.fee),
    cta_label: str(body.cta_label, 80),
    cta_href: str(body.cta_href, 300),
    sort_order: Number(body.sort_order ?? 0) || 0,
    published: body.published !== false
  });
  json(response, 200, { service: { ...rows[0], fee: fromKobo(rows[0].fee_kobo) } });
}

async function saveCourse(request, response, session, id) {
  requireContentEditor(session);
  const body = await readJson(request);
  const courseId = id || validId(body.id, "Course id");
  const rows = await db.upsertCourse({
    id: courseId,
    name: requireString(body.name, "Course name", 160),
    description: str(body.description, 2000),
    fee_kobo: toKobo(body.fee),
    duration: str(body.duration, 80),
    sort_order: Number(body.sort_order ?? 0) || 0,
    published: body.published !== false
  });
  contentChanged();
  json(response, 200, { course: { ...rows[0], fee: fromKobo(rows[0].fee_kobo) } });
}

/**
 * Is the database answering? Cached for a minute so the sign-in screen can
 * say so without every page load paying for a dead network call.
 */
let reachability = { ok: null, checkedAt: 0 };
const REACHABILITY_TTL_MS = 60_000;

async function databaseReachable() {
  if (!db.dbEnabled()) return false;
  const now = Date.now();
  if (reachability.ok !== null && now - reachability.checkedAt < REACHABILITY_TTL_MS) return reachability.ok;
  const ping = await db.dbPing();
  reachability = { ok: Boolean(ping.ok), checkedAt: now };
  return reachability.ok;
}

/* --- Requests ------------------------------------------------------------- */

const KIND_TITLES = {
  "portal-ticket": "Portal support ticket",
  "meeting-booking": "Meeting request",
  "unit-request:website": "Website Unit request",
  "unit-request:webometrics": "Webometrics request",
  "unit-request:training": "Training request",
  "unit-request:networking": "Networking request",
  "unit-request:hardware": "Hardware request",
  "unit-request:software": "Software request",
  "unit-request:innovation": "Innovation request",
  "unit-request:customer": "Customer care request"
};

function summariseRequest(row) {
  const payload = row.payload || {};
  return {
    id: row.id,
    kind: row.kind,
    desk: row.desk,
    status: row.status,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // The card needs a name and a one-line description without knowing the
    // shape of every kind of request.
    title:
      payload.issueLabel ||
      payload.meetingTypeLabel ||
      payload.label ||
      payload.subject ||
      payload.purpose ||
      payload.serviceLabel ||
      KIND_TITLES[row.kind] ||
      row.kind,
    who: payload.student && payload.student.fullName
      ? payload.student.fullName
      : payload.fullName || payload.name || "—",
    contact: payload.student && payload.student.email
      ? payload.student.email
      : payload.email || payload.personalEmail || payload.staffEmail || "",
    payload
  };
}

async function listRequests(response, session, url) {
  // A unit officer gets their own desk whatever the query string says; only an
  // admin may ask for another unit, or for every unit.
  const desk = deskFor(session, url.searchParams.get("desk"));
  const status = url.searchParams.get("status") || undefined;
  let rows = await db.listRequests({ desk, status });

  // The approval gate. A unit officer sees only what the director has let
  // through: a meeting booking appears in their queue at "approved" and goes
  // no further back. Anything still waiting at the director is invisible to
  // them — not greyed out, absent — so "it is in my queue" means "approved".
  if (!isAdmin(session)) {
    rows = rows.filter((row) => visibleToDesk(session, row));
  }

  json(response, 200, {
    requests: rows.map(summariseRequest),
    scope: { desk, all: desk === null }
  });
}

/**
 * Has the director let this request through to the unit?
 *
 * Unit officers may only see what they are meant to act on. A meeting booking
 * still sitting at the director is not theirs to see yet, so it answers "not
 * found" — the same response as a request from another unit, which reveals
 * nothing about whether it exists.
 */
function visibleToDesk(session, row) {
  if (!row) return false;
  if (isAdmin(session)) return true;
  if (!canReachDesk(session, row.desk)) return false;
  if (row.kind === "meeting-booking" && row.status === "new") return false;
  return true;
}

async function getRequestDetail(response, session, id) {
  const row = await db.getRequest(id);
  // Answer as if it does not exist rather than confirm another unit has one,
  // and hold the approval gate for the same reason.
  if (!visibleToDesk(session, row)) {
    throw Object.assign(new Error("That request was not found."), { status: 404 });
  }
  const events = await db.listRequestEvents(id);
  json(response, 200, { request: summariseRequest(row), events });
}

// Review states an officer may set by hand. A booking carries two more that
// only the website can produce, because accepting one creates a Zoom meeting
// and emails the client — see decideBooking() below.
const REQUEST_STATUSES = new Set(["new", "in-progress", "closed"]);

/** A booking is the only kind of request with an accept/decline decision. */
function isBooking(row) {
  return row.kind === "meeting-booking";
}

async function patchRequest(request, response, session, id) {
  const body = await readJson(request);
  const row = await db.getRequest(id);
  if (!visibleToDesk(session, row)) {
    throw Object.assign(new Error("That request was not found."), { status: 404 });
  }

  const patch = {};
  if (body.status !== undefined) {
    const status = String(body.status);
    if (!REQUEST_STATUSES.has(status)) {
      throw Object.assign(new Error("Status must be new, in-progress or closed."), { status: 400 });
    }
    patch.status = status;
  }
  if (body.note !== undefined) patch.note = str(body.note, 4000);
  if (!Object.keys(patch).length) throw Object.assign(new Error("Nothing to update."), { status: 400 });

  const rows = await db.patchRequest(id, patch);
  const changed = [];
  if (patch.status && patch.status !== row.status) changed.push(`status → ${patch.status}`);
  if (patch.note !== undefined) changed.push("note updated");
  await db.addRequestEvent({
    requestId: id,
    kind: patch.status ? patch.status : "note",
    detail: changed.join(" · "),
    author: session.email
  });

  json(response, 200, { request: summariseRequest(rows[0]) });
}

/**
 * Accept or decline a meeting booking.
 *
 * The CMS does not own Zoom or the mail transport, so it does not perform the
 * decision — it asks the website to, then records what actually happened. That
 * ordering matters: the request row is only moved to "accepted" once the
 * website has answered, so the queue never claims something that did not occur.
 *
 * If Zoom refuses, the booking is still accepted (the officer decided it, and
 * the client is coming) and the reason is stored so the officer can fix it and
 * retry. The client is only ever emailed with a link Zoom really created.
 */
async function decideBooking(request, response, session, id) {
  const body = await readJson(request);
  const action = String(body.action || "").toLowerCase();
  const ACTIONS = new Set(["approve", "accept", "send", "decline"]);
  if (!ACTIONS.has(action)) {
    throw Object.assign(new Error('Action must be "approve", "accept", "send" or "decline".'), { status: 400 });
  }

  const row = await db.getRequest(id);
  if (!visibleToDesk(session, row)) {
    throw Object.assign(new Error("That request was not found."), { status: 404 });
  }
  if (!isBooking(row)) {
    throw Object.assign(
      new Error("Only a meeting booking goes through approval. Use the status menu for anything else."),
      { status: 400 }
    );
  }

  // --- who may do which step
  //
  // The director (an admin) approves. The unit officer accepts and sends. An
  // admin can also do the later steps, because a director sometimes has to act
  // when the unit is away — but a unit officer can never approve their own
  // request, which is the whole point of the gate.
  if (action === "approve" && !isAdmin(session)) {
    throw Object.assign(
      new Error("Only the director can approve a request. It will reach your unit once it has been approved."),
      { status: 403 }
    );
  }

  // --- the state machine
  const EXPECTED = {
    approve: ["new"],
    accept: ["approved"],
    send: ["accepted"],
    decline: ["new", "approved", "accepted", "sent"]
  };
  if (!EXPECTED[action].includes(row.status)) {
    throw Object.assign(new Error(explainWrongState(action, row.status)), { status: 409 });
  }

  if (!bridge.bridgeConfigured()) {
    throw Object.assign(new Error(bridge.bridgeProblem()), { status: 503, code: "BRIDGE_CLOSED" });
  }

  const note = str(body.note || "", 2000);
  const notify = body.notify !== false;

  let result;
  try {
    result = await bridge.decideBooking(id, { action, note, notify, author: session.email });
  } catch (error) {
    if (error instanceof bridge.BridgeError) {
      throw Object.assign(new Error(error.message), { status: error.status || 502, code: error.code });
    }
    throw error;
  }

  const meeting = result.meeting || {};

  // --- mirror what the website actually did
  const STATUS_FOR = { approve: "approved", accept: "accepted", send: "sent", decline: "declined" };
  const status = STATUS_FOR[action];
  const released = action === "decline" && (row.status === "accepted" || row.status === "sent");

  const payload = {
    ...(row.payload || {}),
    decision: status,
    decidedBy: session.email,
    decidedAt: meeting.decidedAt || new Date().toISOString(),
    zoomStatus: released
      ? // "cancelled" only when Zoom really cancelled it. If the website had to
        // leave the room standing, say so instead of quietly claiming success.
        ["cancelled", "cancellation-failed"].includes(meeting.zoomStatus)
        ? meeting.zoomStatus
        : "cancellation-failed"
      : meeting.zoomStatus || (row.payload && row.payload.zoomStatus) || "none",
    zoomJoinUrl: released ? null : meeting.zoomLink || null,
    zoomMeetingId: released ? null : meeting.zoomMeetingId || null,
    zoomPassword: released ? null : meeting.zoomPassword || null,
    zoomError: meeting.zoomError || "",
    approvedBy: meeting.approvedBy || (action === "approve" ? session.email : row.payload && row.payload.approvedBy) || "",
    approvedAt: meeting.approvedAt || (action === "approve" ? new Date().toISOString() : row.payload && row.payload.approvedAt) || "",
    acceptedBy: meeting.acceptedBy || (action === "accept" ? session.email : row.payload && row.payload.acceptedBy) || "",
    acceptedAt: meeting.acceptedAt || (action === "accept" ? new Date().toISOString() : row.payload && row.payload.acceptedAt) || "",
    sentBy: meeting.sentBy || (action === "send" ? session.email : row.payload && row.payload.sentBy) || "",
    sentAt: meeting.sentAt || (action === "send" ? new Date().toISOString() : row.payload && row.payload.sentAt) || ""
  };

  await db.patchRequest(id, { status, payload, note: note || row.note });
  await db.addRequestEvent({
    requestId: id,
    kind: status,
    detail: describeStep(action, meeting, result, released, notify),
    author: session.email
  });

  json(response, 200, {
    request: summariseRequest((await db.getRequest(id)) || { ...row, status, payload }),
    zoom: result.zoom || null,
    emailed: Boolean(result.emailed),
    emailError: result.emailError || "",
    awaitingSend: Boolean(result.awaitingSend)
  });
}

/** A sentence that explains why this step is not available yet. */
function explainWrongState(action, status) {
  const labels = {
    new: "new — waiting for the director",
    approved: "approved — waiting for the Innovation Unit",
    accepted: "accepted — the Zoom link is ready to send",
    sent: "sent — the client already has the link",
    declined: "declined",
    "in-progress": "in progress",
    closed: "closed"
  };
  const now = labels[status] || status;

  if (status === "declined") return "That booking was declined. Start again from the website.";
  if (action === "approve") {
    if (status === "approved") return "The director has already approved this request.";
    return `That request is ${now}, so there is nothing to approve.`;
  }
  if (action === "accept") {
    if (status === "new") {
      return "This request has not been approved by the director yet, so it cannot be accepted. It will appear in the Innovation Unit once it is approved.";
    }
    if (status === "accepted" || status === "sent") return "That booking has already been accepted.";
    return `That request is ${now}, so it cannot be accepted.`;
  }
  if (action === "send") {
    if (status === "new" || status === "approved") {
      return "There is no Zoom link yet. Accept the booking first, so Zoom creates the meeting.";
    }
    if (status === "sent") return "The link has already been sent for this booking.";
    return `That request is ${now}, so there is nothing to send.`;
  }
  return `That request is ${now}.`;
}

/** One line for the history, saying what really happened. */
function describeStep(action, meeting, result, released, notify) {
  const mail = result.emailed ? " · client emailed" : notify === false ? " · client not emailed" : " · client email failed";
  if (action === "approve") return "approved by the director · sent to the Innovation Unit";
  if (action === "accept") {
    return `accepted · zoom ${meeting.zoomStatus || "none"}${meeting.zoomMeetingId ? ` ${meeting.zoomMeetingId}` : ""} · link held until sent`;
  }
  if (action === "send") return "zoom link emailed to the client";
  if (released) {
    // A release that could not delete the room is not the same event as one
    // that did, and the difference is somebody's wasted journey. Say which.
    //
    // Read it from the booking the website returned (zoomStatus is the field it
    // actually fills in) rather than a flag that only existed inside the
    // website — reading the wrong field made every successful cancellation
    // report itself as a failure.
    const cancelled = meeting && meeting.zoomStatus === "cancelled";
    return cancelled
      ? `released · zoom meeting cancelled${mail}`
      : `released · THE ZOOM ROOM IS STILL OPEN — cancel it by hand in Zoom${mail}`;
  }
  return `declined${mail}`;
}

async function addEvent(request, response, session, id) {
  const row = await db.getRequest(id);
  if (!visibleToDesk(session, row)) {
    throw Object.assign(new Error("That request was not found."), { status: 404 });
  }
  const body = await readJson(request);
  const detail = requireString(body.detail, "Detail", 2000);
  await db.addRequestEvent({ requestId: id, kind: str(body.kind, 40) || "note", detail, author: session.email });
  const events = await db.listRequestEvents(id);
  json(response, 200, { events });
}

async function overview(response, session) {
  const ping = await db.dbPing();
  const all = await db.requestCounts();

  // A unit officer gets only their own row. An admin gets the whole board.
  let counts = isAdmin(session) ? all : session.desk && all[session.desk] ? { [session.desk]: all[session.desk] } : {};

  // ...and only the part of that row they can actually see. Without this the
  // glance said "1 new" while the queue it summarises showed nothing, because
  // unapproved requests are hidden from the unit. A count that disagrees with
  // the list underneath it is worse than no count.
  if (!isAdmin(session)) {
    const unapproved = await db.unapprovedMeetingCounts();
    for (const desk of Object.keys(counts)) {
      const hidden = unapproved[desk] || 0;
      if (!hidden) continue;
      const room = { ...counts[desk] };
      room.new = Math.max(0, (room.new || 0) - hidden);
      if (!room.new) delete room.new;
      counts[desk] = room;
    }
  }

  const totals = { new: 0, approved: 0, accepted: 0, sent: 0, declined: 0 };
  for (const desk of Object.values(counts)) {
    for (const [status, n] of Object.entries(desk)) {
      totals[status] = (totals[status] || 0) + n;
    }
  }

  json(response, 200, {
    counts,
    totals,
    editors: isAdmin(session) ? await db.countCmsUsers().catch(() => 0) : null,
    database: { label: db.dbLabel(), ...ping }
  });
}

/* --- Staff accounts ------------------------------------------------------- */

/**
 * Creating and managing logins is an admin job. Passwords are hashed here and
 * never returned; the API answers with the account, not the secret.
 */
async function listAccounts(response, session) {
  requireAdmin(session);
  const users = await db.listCmsUsers();
  json(response, 200, {
    accounts: users.map((user) => ({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      desk: user.desk || null,
      active: user.active !== false,
      // A person who registered but has not been approved yet is not a
      // working account; the Staff screen says so instead of listing them
      // beside real ones with no explanation.
      status: user.status || "active",
      askedFor: user.requested_role === "admin" ? "director" : user.requested_desk || null,
      lastSeenAt: user.last_seen_at,
      createdAt: user.created_at
    }))
  });
}

// Same shape the website uses. The loose version accepted "<" and ">".
const EMAIL_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

async function createAccount(request, response, session) {
  requireAdmin(session);
  const body = await readJson(request);

  const email = requireString(body.email, "Email", 160).toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    throw Object.assign(new Error("That does not look like an email address."), { status: 400 });
  }

  const name = str(body.name, 120) || email.split("@")[0];
  const role = body.admin === true ? "admin" : "editor";
  if (!ALLOWED_ROLES.has(role)) {
    throw Object.assign(new Error("That account role is not recognised."), { status: 400 });
  }

  // A unit account must name a real unit: that is what its access is scoped by.
  let desk = null;
  if (role !== "admin") {
    desk = requireString(body.desk, "Unit", 40).toLowerCase();
    const units = await db.listUnits();
    if (!units.some((unit) => unit.id === desk)) {
      throw Object.assign(new Error("That unit does not exist."), { status: 400 });
    }
  }

  const password = requireString(body.password, "Password", 200);
  if (password.length < 10) {
    throw Object.assign(new Error("Use a password of at least 10 characters."), { status: 400 });
  }

  if (await db.findCmsUserByEmail(email)) {
    throw Object.assign(new Error("An account with that email already exists."), { status: 409 });
  }

  const rows = await db.createCmsUser({
    email,
    name,
    role,
    desk,
    password_hash: auth.hashPassword(password)
  });
  const user = rows[0];
  json(response, 201, {
    account: { id: user.id, email: user.email, name: user.name, role: user.role, desk: user.desk || null }
  });
}

async function updateAccount(request, response, session, id) {
  requireAdmin(session);
  const body = await readJson(request);
  const user = await db.findCmsUserById(id);
  if (!user) throw Object.assign(new Error("That account was not found."), { status: 404 });

  const patch = {};

  if (body.name !== undefined) patch.name = str(body.name, 120);

  if (body.desk !== undefined) {
    if (body.desk === null || body.desk === "") {
      patch.desk = null;
    } else {
      const desk = String(body.desk).toLowerCase();
      const units = await db.listUnits();
      if (!units.some((unit) => unit.id === desk)) {
        throw Object.assign(new Error("That unit does not exist."), { status: 400 });
      }
      patch.desk = desk;
    }
  }

  if (body.admin !== undefined) {
    patch.role = body.admin === true ? "admin" : "editor";
  }

  if (body.active !== undefined) patch.active = Boolean(body.active);

  // A new password, for the "they forgot it" case. Never readable afterwards.
  if (body.password !== undefined) {
    const password = requireString(body.password, "Password", 200);
    if (password.length < 10) {
      throw Object.assign(new Error("Use a password of at least 10 characters."), { status: 400 });
    }
    patch.password_hash = auth.hashPassword(password);
  }

  if (!Object.keys(patch).length) throw Object.assign(new Error("Nothing to update."), { status: 400 });

  // An account that signs itself out of admin, or out of its own unit, is a
  // mistake worth refusing rather than explaining afterwards.
  if (user.email === session.email && patch.role && patch.role !== "admin" && user.role === "admin") {
    const admins = (await db.listCmsUsers()).filter((row) => row.role === "admin" && row.active !== false);
    if (admins.length <= 1) {
      throw Object.assign(new Error("This is the only admin account. Make another admin first."), { status: 400 });
    }
  }

  const rows = await db.updateCmsUser(id, patch);
  const updated = rows[0];
  json(response, 200, {
    account: {
      id: updated.id,
      email: updated.email,
      name: updated.name,
      role: updated.role,
      desk: updated.desk || null,
      active: updated.active !== false
    }
  });
}

async function deleteAccount(response, session, id) {
  requireAdmin(session);
  const user = await db.findCmsUserById(id);
  if (!user) throw Object.assign(new Error("That account was not found."), { status: 404 });
  if (user.email === session.email) {
    throw Object.assign(new Error("You cannot delete the account you are signed in with."), { status: 400 });
  }
  await db.deleteCmsUser(id);
  json(response, 200, { deleted: user.email });
}

/* --- Registration ---------------------------------------------------------
 *
 * A unit officer does not ask for an account — they register, and the
 * director says yes. Two things follow from that:
 *
 *   - registering is the only unauthenticated write, so it is rate-limited and
 *     it can only ever create a `pending` row. It cannot choose to be an admin
 *     and cannot grant itself a unit; it can only ask.
 *   - the unit is fixed at the moment of approval, by the director. If the
 *     person asked for the wrong office, the director changes it there rather
 *     than the person re-registering.
 */

/**
 * The address a request came from, for rate-limiting registrations.
 *
 * Only used to slow down guessing and spam; it never identifies a person. The
 * forwarded header is honoured because the CMS runs behind the preview proxy,
 * where every request would otherwise look like the same local address.
 */
function clientIp(request) {
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return String(request.socket && request.socket.remoteAddress ? request.socket.remoteAddress : "unknown");
}

const REGISTER_LOCK = new Map();       // ip -> { count, resetAt }
const REGISTER_MAX = 5;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;

function registrationAllowed(ip) {
  const entry = REGISTER_LOCK.get(ip);
  if (!entry || entry.resetAt <= Date.now()) return true;
  return entry.count < REGISTER_MAX;
}

function noteRegistration(ip) {
  const entry = REGISTER_LOCK.get(ip);
  if (!entry || entry.resetAt <= Date.now()) {
    REGISTER_LOCK.set(ip, { count: 1, resetAt: Date.now() + REGISTER_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

/** The units a person may ask for, with the director's own office named. */
async function registrationChoices() {
  const units = await db.listUnits();
  return [
    { id: "director", label: "Director (sees every unit and approves registrations)", role: "admin" },
    ...units
      .filter((unit) => unit && unit.id)
      .map((unit) => ({ id: unit.id, label: unit.name || unit.label || unit.id, role: "editor" }))
  ];
}

async function handleRegister(request, response) {
  const ip = clientIp(request);
  if (!registrationAllowed(ip)) {
    throw Object.assign(
      new Error("Too many registrations from this connection. Try again in an hour."),
      { status: 429 }
    );
  }

  const body = await readJson(request);
  const email = requireString(body.email, "Email", 160).toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    throw Object.assign(new Error("That does not look like an email address."), { status: 400 });
  }

  const name = requireString(body.name, "Your name", 120);
  const asked = requireString(body.office, "Office", 40).toLowerCase();

  const choices = await registrationChoices();
  const choice = choices.find((entry) => entry.id === asked);
  if (!choice) {
    throw Object.assign(new Error("Choose the office you work in."), { status: 400 });
  }

  const password = requireString(body.password, "Password", 200);
  if (password.length < 10) {
    throw Object.assign(new Error("Use a password of at least 10 characters."), { status: 400 });
  }

  if (await db.emailIsTaken(email)) {
    // Deliberately the same answer for a pending, active or rejected account:
    // this endpoint must not tell a stranger which addresses exist.
    throw Object.assign(
      new Error("An account with that email already exists. Sign in, or ask the director to reset it."),
      { status: 409 }
    );
  }

  noteRegistration(ip);

  // Everything here is a *request*. `role` and `desk` stay null so a pending
  // row cannot be treated as a working account by any later query.
  const rows = await db.createCmsUser({
    email,
    name,
    role: "editor",
    desk: null,
    password_hash: auth.hashPassword(password),
    status: "pending",
    requested_desk: choice.role === "admin" ? null : choice.id,
    requested_role: choice.role
  });
  const user = rows[0];

  console.log(`[register] ${email} asked to join as ${choice.id} (waiting for the director)`);

  json(response, 201, {
    registered: true,
    pending: true,
    account: { email: user.email, name: user.name },
    message:
      "Registration received. The director has to approve it before you can sign in — it usually takes a working day."
  });
}

async function listPending(request, response, session) {
  requireAdmin(session);
  const [rows, choices] = await Promise.all([db.listPendingUsers(), registrationChoices()]);
  json(response, 200, {
    pending: rows.map((row) => ({
      id: row.id,
      email: row.email,
      name: row.name,
      createdAt: row.created_at,
      askedFor: row.requested_role === "admin" ? "director" : row.requested_desk || "",
      askedForLabel:
        row.requested_role === "admin"
          ? "Director"
          : (choices.find((c) => c.id === row.requested_desk) || {}).label || row.requested_desk || "—"
    })),
    choices
  });
}

/**
 * Say yes.
 *
 * The director may hand over a different unit than the one asked for: the
 * office someone works in is the director's to know, not the registrant's to
 * declare. `desk` here wins over what was requested.
 */
async function approveRegistration(request, response, session, id) {
  requireAdmin(session);
  const body = await readJson(request);

  const row = await db.findCmsUserById(id);
  if (!row) throw Object.assign(new Error("That registration was not found."), { status: 404 });
  if (row.status !== "pending") {
    throw Object.assign(new Error("That registration has already been reviewed."), { status: 409 });
  }

  const role = body.role === "admin" ? "admin" : body.role === "editor" ? "editor" : row.requested_role || "editor";
  if (!ALLOWED_ROLES.has(role)) {
    throw Object.assign(new Error("That role is not recognised."), { status: 400 });
  }

  let desk = null;
  if (role !== "admin") {
    const wanted = String(body.desk || row.requested_desk || "").toLowerCase();
    const units = await db.listUnits();
    if (!units.some((unit) => unit.id === wanted)) {
      throw Object.assign(
        new Error("Choose which unit this person answers for before approving."),
        { status: 400 }
      );
    }
    desk = wanted;
  }

  const rows = await db.approveCmsUser(id, { desk, role, reviewer: session.email });
  // Password hashes must never leave the server, even to the director.
  const approved = rows[0] || {};
  delete approved.password_hash;

  json(response, 200, {
    approved: { id: approved.id, email: approved.email, name: approved.name, role: approved.role, desk: approved.desk || null }
  });
}

async function rejectRegistration(request, response, session, id) {
  requireAdmin(session);
  const row = await db.findCmsUserById(id);
  if (!row) throw Object.assign(new Error("That registration was not found."), { status: 404 });
  if (row.status !== "pending") {
    throw Object.assign(new Error("That registration has already been reviewed."), { status: 409 });
  }
  const rows = await db.rejectCmsUser(id, session.email);
  const rejected = rows[0] || {};
  delete rejected.password_hash;
  json(response, 200, { rejected: { id: rejected.id, email: rejected.email } });
}

/* --- Forgot password ------------------------------------------------------
 *
 * Two public steps and one private one.
 *
 *   POST /api/forgot          { email }            → always the same sentence
 *   GET  /api/reset/:token                         → is this link good?
 *   POST /api/reset/:token    { password }         → set it and sign out
 *
 * The first must never reveal whether an address has an account, so its answer
 * is identical either way. The other two answer honestly: by then the person
 * already holds a token that only reached them.
 */

async function handleForgot(request, response) {
  const body = await readJson(request);
  const email = String(body.email || "").trim().toLowerCase();

  const sameAnswer = {
    sent: true,
    message:
      "If that email belongs to an account here, a reset link is on its way. The link works for one hour."
  };

  if (!email || !EMAIL_PATTERN.test(email)) {
    throw Object.assign(new Error("Enter the email address you registered with."), { status: 400 });
  }

  if (!mail.mailConfigured()) {
    // Better to say this than to claim a link was sent into a void.
    throw Object.assign(
      new Error(
        "This CMS cannot send email yet, so a reset link cannot be delivered. Ask the director to set your password from the Staff tab."
      ),
      { status: 503, code: "MAIL_NOT_CONFIGURED" }
    );
  }

  // Rate limit per address, so this cannot be used to flood somebody.
  if (!auth.resetAllowed(email)) {
    // Still the same sentence: the limit is not a fact about their account.
    json(response, 200, sameAnswer);
    return;
  }

  const user = await auth.findAccountForReset(email);
  if (!user) {
    // No account, or one that cannot sign in. Same answer, same timing shape.
    json(response, 200, sameAnswer);
    return;
  }

  auth.noteReset(email);
  const { token } = await auth.startPasswordReset(user);

  const base = String(process.env.PUBLIC_URL || process.env.CMS_PUBLIC_URL || "").replace(/\/+$/, "");
  const link = base ? `${base}/?reset=${token}` : `/?reset=${token}`;
  const minutes = 60;

  const sent = await mail.send({
    to: user.email,
    subject: "Reset your ICT Content Management password",
    heading: "Password reset",
    text:
      `Someone asked to reset the password for ${user.email} at the ICT Innovation Center content system.\n\n` +
      `Open this link to choose a new password:\n${link}\n\n` +
      `The link works once, and only for ${minutes} minutes.\n\n` +
      `If this was not you, ignore this message — your password has not changed.`,
    variables: {
      reset_link: link,
      expires_minutes: String(minutes),
      account_email: user.email
    }
  });

  if (!sent.ok) {
    console.error("[forgot] could not send the reset link:", sent.error);
    throw Object.assign(
      new Error(
        "The reset email could not be sent just now. Try again in a few minutes, or ask the director to set your password."
      ),
      { status: 502, code: "MAIL_FAILED" }
    );
  }

  console.log(`[forgot] reset link sent to ${user.email}`);
  json(response, 200, sameAnswer);
}

/** Is this link still good? The page asks before showing a password field. */
async function handleResetCheck(request, response, token) {
  const checked = await auth.checkResetToken(token);
  if (!checked.ok) {
    json(response, 200, { valid: false, reason: checked.reason });
    return;
  }
  json(response, 200, {
    valid: true,
    email: checked.user.email,
    name: checked.user.name || ""
  });
}

async function handleResetSubmit(request, response, token) {
  const body = await readJson(request);
  const password = String(body.password || "");
  if (password.length < 10) {
    throw Object.assign(new Error("Use a password of at least 10 characters."), { status: 400 });
  }
  if (body.confirm !== undefined && String(body.confirm) !== password) {
    throw Object.assign(new Error("The two passwords do not match."), { status: 400 });
  }

  const result = await auth.completePasswordReset(token, password);
  console.log(`[reset] password changed for ${result.email}; their sessions were ended`);
  json(response, 200, {
    reset: true,
    email: result.email,
    message: "Your password has been changed. You can sign in with the new one."
  });
}

/* --- Router --------------------------------------------------------------- */

/**
 * Handle every /api request. The pages themselves are served by server.js,
 * which also owns the HTTP details; this file only knows data.
 *
 * Returns true when the request was ours, false when the path is unknown.
 */
async function handleApi(request, response, url) {
  const pathname = url.pathname;
  if (!pathname.startsWith("/api/")) return false;

  const route = pathname.slice("/api/".length).replace(/\/$/, "");

  try {
    // --- session (the only unauthenticated routes)
    if (route === "session") {
      if (request.method === "POST") {
        const body = await readJson(request);
        const { user, token } = await auth.signIn(body.email, body.password);
        // The token goes in the body as well as the cookie. A browser that
        // refuses to store the cookie (a preview pane does) can still keep the
        // token and send it as a header; one that stores it never has to.
        json(
          response,
          200,
          { user: describeUser(user), token },
          { "Set-Cookie": auth.sessionCookie(token, isSecure(request)) }
        );
        return true;
      }
      if (request.method === "DELETE") {
        // Whichever way this session arrived, end it: the header token and the
        // cookie can be the same string, but not always.
        const headerToken = bearerToken(request);
        const cookieToken = auth.getCookie(request, auth.SESSION_COOKIE);
        if (headerToken) auth.endSession(headerToken);
        if (cookieToken && cookieToken !== headerToken) auth.endSession(cookieToken);
        json(response, 200, { signedOut: true }, { "Set-Cookie": auth.clearCookie() });
        return true;
      }
      if (request.method === "GET") {
        const headerToken = bearerToken(request);
        const session = headerToken
          ? await auth.readSession(headerToken)
          : await auth.sessionFromRequest(request);
        json(response, 200, {
          signedIn: Boolean(session),
          user: session ? describeUser(session) : null,
          // Where the public site lives. The CMS and the site are separate
          // applications, so the CMS has to be told the address to link to.
          site: process.env.SITE_URL || "http://localhost:3000",
          // Accepting a booking runs on the website (it owns Zoom and the
          // mail transport). The client needs to know whether that is wired
          // up before it offers the button.
          bridge: {
            ready: bridge.bridgeConfigured(),
            website: process.env.WEBSITE_URL || "",
            reason: bridge.bridgeProblem()
          },
          database: {
            label: db.dbLabel(),
            enabled: db.dbEnabled(),
            ok: await databaseReachable(),
            // Say why it is down, in words a member of staff can act on.
            reason: db.dbEnabled()
              ? "The database did not answer. Content is still served from index.html and nothing can be saved until it is back."
              : "No database is configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY in .env and restart the server."
          }
        });
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    // --- register: the other unauthenticated route.
    //
    // It can only create a row waiting for the director, so the worst a
    // stranger can do is ask. Rate-limited inside the handler.
    if (route === "register") {
      if (request.method === "POST") {
        await handleRegister(request, response);
        return true;
      }
      if (request.method === "GET") {
        // The offices a person may ask for, so the form can list them.
        json(response, 200, { offices: await registrationChoices() });
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    // --- forgot password: public, because the person cannot sign in.
    if (route === "forgot") {
      if (request.method === "POST") {
        await handleForgot(request, response);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const resetMatch = route.match(/^reset\/([A-Za-z0-9]+)$/);
    if (resetMatch) {
      const token = resetMatch[1];
      if (request.method === "GET") {
        await handleResetCheck(request, response, token);
        return true;
      }
      if (request.method === "POST") {
        await handleResetSubmit(request, response, token);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    // --- everything below needs a session
    const session = await requireSession(request, response);
    if (!session) return true;

    if (route === "registrations") {
      if (request.method === "GET") {
        await listPending(request, response, session);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const registrationMatch = route.match(/^registrations\/([^/]+)\/(approve|reject)$/);
    if (registrationMatch) {
      const id = decodeURIComponent(registrationMatch[1]);
      if (request.method !== "POST") {
        json(response, 405, { error: "Method not allowed." });
        return true;
      }
      if (registrationMatch[2] === "approve") {
        await approveRegistration(request, response, session, id);
      } else {
        await rejectRegistration(request, response, session, id);
      }
      return true;
    }

    if (route === "accounts") {
      if (request.method === "GET") {
        await listAccounts(response, session);
        return true;
      }
      if (request.method === "POST") {
        await createAccount(request, response, session);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const accountMatch = route.match(/^accounts\/([^/]+)$/);
    if (accountMatch) {
      const id = decodeURIComponent(accountMatch[1]);
      if (request.method === "PATCH") {
        await updateAccount(request, response, session, id);
        return true;
      }
      if (request.method === "DELETE") {
        await deleteAccount(response, session, id);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    if (route === "overview" && request.method === "GET") {
      await overview(response, session);
      return true;
    }

    if (route === "content") {
      if (request.method === "GET") {
        await listContent(response);
        return true;
      }
      if (request.method === "POST") {
        await saveContent(request, response, session, null);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const contentKey = route.match(/^content\/(.+)$/);
    if (contentKey) {
      const key = decodeURIComponent(contentKey[1]);
      if (request.method === "PUT") {
        await saveContent(request, response, session, key);
        return true;
      }
      if (request.method === "DELETE") {
        requireContentEditor(session);
        await deleteContentBlock(response, session, key);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    if (route === "collections" && request.method === "GET") {
      await listCollections(response);
      return true;
    }

    const unitMatch = route.match(/^units\/?([^/]*)$/);
    if (unitMatch && request.method === "GET" && !unitMatch[1]) {
      json(response, 200, { units: await db.listUnits() });
      return true;
    }
    if (unitMatch && request.method !== "GET") {
      await saveUnit(request, response, session, unitMatch[1] ? validId(unitMatch[1], "Unit id") : null);
      return true;
    }
    if (unitMatch && unitMatch[1] && request.method === "DELETE") {
      await db.deleteUnit(validId(unitMatch[1], "Unit id"));
      json(response, 200, { deleted: unitMatch[1] });
      return true;
    }

    const serviceMatch = route.match(/^services\/?([^/]*)$/);
    if (serviceMatch && request.method === "GET" && !serviceMatch[1]) {
      const rows = await db.listServices();
      json(response, 200, { services: rows.map((row) => ({ ...row, fee: fromKobo(row.fee_kobo) })) });
      return true;
    }
    if (serviceMatch && request.method !== "GET") {
      await saveService(request, response, session, serviceMatch[1] ? validId(serviceMatch[1], "Service id") : null);
      return true;
    }
    if (serviceMatch && serviceMatch[1] && request.method === "DELETE") {
      await db.deleteService(validId(serviceMatch[1], "Service id"));
      json(response, 200, { deleted: serviceMatch[1] });
      return true;
    }

    const courseMatch = route.match(/^courses\/?([^/]*)$/);
    if (courseMatch && request.method === "GET" && !courseMatch[1]) {
      const rows = await db.listCourses();
      json(response, 200, { courses: rows.map((row) => ({ ...row, fee: fromKobo(row.fee_kobo) })) });
      return true;
    }
    if (courseMatch && request.method !== "GET") {
      await saveCourse(request, response, session, courseMatch[1] ? validId(courseMatch[1], "Course id") : null);
      return true;
    }
    if (courseMatch && courseMatch[1] && request.method === "DELETE") {
      await db.deleteCourse(validId(courseMatch[1], "Course id"));
      json(response, 200, { deleted: courseMatch[1] });
      return true;
    }

    if (route === "requests" && request.method === "GET") {
      await listRequests(response, session, url);
      return true;
    }

    const requestMatch = route.match(/^requests\/([^/]+)$/);
    if (requestMatch) {
      const id = decodeURIComponent(requestMatch[1]);
      if (request.method === "GET") {
        await getRequestDetail(response, session, id);
        return true;
      }
      if (request.method === "PATCH") {
        await patchRequest(request, response, session, id);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const decisionMatch = route.match(/^requests\/([^/]+)\/decision$/);
    if (decisionMatch && request.method === "POST") {
      await decideBooking(request, response, session, decodeURIComponent(decisionMatch[1]));
      return true;
    }

    const eventMatch = route.match(/^requests\/([^/]+)\/events$/);
    if (eventMatch && request.method === "POST") {
      await addEvent(request, response, session, decodeURIComponent(eventMatch[1]));
      return true;
    }

    json(response, 404, { error: "Not found." });
    return true;
  } catch (error) {
    // Every failure reaches the browser as a sentence, not a stack trace.
    const status = error.status || (error instanceof db.DbError ? error.status : 500);
    if (status >= 500) console.error("[cms]", error.message, error.detail || "");
    json(response, status, { error: error.message || "Something went wrong." });
    return true;
  }
}

/**
 * A save is worth one line in the log: it is the trail that shows who changed
 * what, and it lets an operator confirm the write really happened.
 *
 * The public site runs in a different process and refreshes its small content
 * cache on its own, so nothing has to be told across the boundary.
 */
function contentChanged() {
  // Deliberately quiet per-block; the request log already names the route.
}

module.exports = { handleApi };
