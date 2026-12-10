
/* ==========================================================================
   CMS client. No framework, no build step: the whole thing is a few hundred
   lines of vanilla JS so it can be read and changed by whoever inherits it.

   Every request goes through api(), which is the only place that knows the
   CMS speaks JSON, and which surfaces the server's own error sentence rather
   than inventing a friendlier one.
   ========================================================================== */

const state = {
  user: null,
  view: "overview",
  content: [],
  requests: [],
  detailId: null,
  filter: { desk: "", status: "" },
  // Whether the CMS can ask the website to accept bookings, and if not, why.
  bridge: { ready: null, website: "", reason: "" },
  collections: { units: [], services: [], courses: [] }
};

const $ = (selector) => document.querySelector(selector);
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;
    else if (key.startsWith("data-")) node.setAttribute(key, value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of children) {
    if (child == null) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
};

/* --- API ------------------------------------------------------------------ */

/**
 * The session for this tab. The cookie is the normal path; this is the fallback
 * for a browser that will not store the cookie — a preview pane refuses, which
 * otherwise signs the user out the moment they click anything.
 *
 * Held in sessionStorage, which is cleared when the tab closes, and never in a
 * URL or a log.
 */
const TOKEN_KEY = "ict_cms_token";

// Kept in a variable as well as in storage.
//
// A preview pane runs the page in a sandbox with no same-origin permission:
// the document has an opaque origin, and localStorage, sessionStorage and even
// document.cookie all THROW there. Anything that only reads storage loses the
// session on the next request, which is exactly "it keeps signing me out".
// The variable survives every request this page makes, and is lost only when
// the page itself is reloaded — a far better failure than losing it on click.
let memoryToken = "";

function heldToken() {
  if (memoryToken) return memoryToken;
  try {
    const stored = sessionStorage.getItem(TOKEN_KEY);
    if (stored) return stored;
  } catch {
    /* no storage */
  }
  // Last resort, and the only thing that survives a reload in a strict sandbox:
  // the page's own address. A sandboxed frame has no storage at all, and both
  // window.name and the URL hash are cleared on reload — but a query string on
  // the frame's src is simply loaded again.
  try {
    const match = location.search.match(/[?&]k=([A-Za-z0-9_-]+)/);
    if (match) return match[1];
  } catch {
    /* nothing */
  }
  return "";
}

function holdToken(token) {
  memoryToken = token || "";

  // Where the token can live, in order of preference:
  //   1. sessionStorage — gone when the tab closes, which is right.
  //   2. the address bar — the only thing that survives a reload in a pane
  //      that refuses storage.
  let stored = false;
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
    stored = true;
  } catch {
    /* A sandboxed pane has no storage at all. */
  }

  const url = new URL(location.href);
  if (token) url.searchParams.set("k", token);
  else url.searchParams.delete("k");

  let inAddressBar = false;
  try {
    // replaceState first: no reload, no extra history entry.
    history.replaceState(null, "", url.toString());
    inAddressBar = true;
  } catch {
    /* Refused by an opaque-origin frame. Fall through. */
  }

  if (!inAddressBar && token) {
    // Neither storage nor the history API is available. The pane will reload
    // this frame at some point — an Arena preview does it on its own — and when
    // it does, the token has to be in the address it asks for. A single
    // navigation puts it there; without it the editor is signed out on the
    // next refresh no matter how fast they work.
    try {
      location.replace(url.toString());
    } catch {
      /* Nothing further to try; the in-memory token still covers this page. */
    }
  }
}

async function api(path, options = {}) {
  const token = heldToken();
  const response = await fetch(`/api/${path}`, {
    credentials: "same-origin",
    ...options,
    // Callers pass their own headers; merge rather than replace, or a caller
    // that sets Content-Type silently drops the token.
    headers: {
      "Content-Type": "application/json",
      // Not `Authorization: Bearer`. A preview pane's proxy uses that header
      // for its own access token and consumes it, so the CMS would receive the
      // request with no token and answer 401 — which is what "your session has
      // ended" was really reporting. This header belongs to the CMS alone.
      ...(token ? { "X-CMS-Session": token } : {}),
      ...((options && options.headers) || {})
    }
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    // A 401 on an ordinary call means the session died *while the user was
    // working* — the tab was left open past expiry, or the server restarted
    // without the session row. Say that, because it is true and it explains
    // why the page they were on went away.
    //
    // But a 401 from the sign-in call itself is just a wrong password. Showing
    // "Your session has ended" there replaces the one useful sentence ("that
    // email and password do not match") with one that sends the user round the
    // same loop again.
    const isSignInCall = path === "session" && options.method === "POST";
    if (response.status === 401 && state.user && !isSignInCall) {
      showSignin("Your session has ended. Sign in again.");
    }
    throw new Error((data && data.error) || `Request failed (${response.status}).`);
  }
  return data;
}

/* --- Toast ---------------------------------------------------------------- */

let toastTimer = null;
function toast(message, kind = "ok") {
  const existing = $(".toast");
  if (existing) existing.remove();
  const node = el("div", { class: `toast${kind === "error" ? " is-error" : ""}`, role: "status", text: message });
  document.body.append(node);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.remove(), kind === "error" ? 6000 : 3000);
}

function setSaveState(message, kind = "ok") {
  const node = $("#save-state");
  node.textContent = message;
  node.classList.toggle("is-error", kind === "error");
  if (message) setTimeout(() => { if (node.textContent === message) node.textContent = ""; }, 4000);
}

/* --- Password reveal ------------------------------------------------------ */

/**
 * One delegated handler for every eye button, including ones drawn later by
 * the Staff screen. Pressing it swaps the field between `password` and `text`,
 * and the icon swaps with it, so the picture always shows what the press will
 * do rather than what the field currently is.
 *
 * Changing the type does not disturb the value or the caret, and the field
 * keeps `autocomplete` so password managers still recognise it.
 */
function wirePasswordReveal() {
  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-reveal]");
    if (!button) return;

    const field = document.getElementById(button.dataset.reveal);
    if (!field) return;

    const revealed = field.type === "text";
    field.type = revealed ? "password" : "text";
    button.setAttribute("aria-pressed", String(!revealed));
    button.setAttribute("aria-label", revealed ? "Show password" : "Hide password");
    button.title = revealed ? "Show password" : "Hide password";

    // Keep the caret where it was, so revealing mid-typing is not disruptive.
    if (!revealed) {
      const end = field.value.length;
      field.focus();
      field.setSelectionRange(end, end);
    }
  });
}

wirePasswordReveal();

/** The markup for an eye button, for fields built in JavaScript. */
function eyeButton(fieldId) {
  const button = el("button", {
    class: "eye",
    type: "button",
    "data-reveal": fieldId,
    "aria-label": "Show password",
    "aria-pressed": "false",
    title: "Show password"
  });
  button.innerHTML =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">' +
    '<path class="eye-open" d="M1.5 12S5.4 5.5 12 5.5 22.5 12 22.5 12 18.6 18.5 12 18.5 1.5 12 1.5 12Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' +
    '<circle class="eye-open" cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.6"/>' +
    '<path class="eye-shut" d="M3 3l18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
    '<path class="eye-shut" d="M9.9 5.8A10.6 10.6 0 0 1 12 5.5c6.6 0 10.5 6.5 10.5 6.5a17.6 17.6 0 0 1-3.3 4M6.3 7.8A17.5 17.5 0 0 0 1.5 12S5.4 18.5 12 18.5a10.4 10.4 0 0 0 3.9-.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
    "</svg>";
  return button;
}

/** A password input with its eye, for fields built in JavaScript. */
function passwordField(props = {}) {
  const wrapper = el("div", { class: "password-field" });
  const input = el("input", { type: "password", ...props });
  input.id = props.id || `pw-${Math.random().toString(36).slice(2, 8)}`;
  wrapper.append(input, eyeButton(input.id));
  return { wrapper, input };
}

/* --- Sign in -------------------------------------------------------------- */

function showSignin(message) {
  state.user = null;
  $("#app").hidden = true;
  $("#signin").hidden = false;
  // Whatever card was showing, a sign-in screen means the sign-in card.
  for (const selector of ["#register-form", "#forgot-form", "#reset-form"]) {
    const card = $(selector);
    if (card) card.hidden = true;
  }
  const signinForm = $("#signin-form");
  if (signinForm) signinForm.hidden = false;
  const status = $("#signin-status");
  status.textContent = message || "";
  status.className = `form-status${message ? " is-error" : ""}`;
}

/**
 * Each staff member signs in and lands on their own unit's queue.
 *
 *   admin  — Overview (every unit), and every tab
 *   unit   — Requests, scoped by the server to their unit; no site content
 */
function landingView(user) {
  // The director lands on the queue only they can clear: requests waiting for
  // approval, plus people waiting for an account. A unit officer lands on their
  // own queue, which by then holds only work the director has already let
  // through, and only for their unit — the server scopes it, not this page.
  //
  // The server sends `landing` with the session so this rule lives in one
  // place; the fallback keeps an older tab working.
  if (user && user.landing) return user.landing;
  return user.admin ? "approvals" : "requests";
}

function showApp(user) {
  state.user = user;
  $("#signin").hidden = true;
  $("#app").hidden = false;

  // Say who they are and which unit they answer for.
  const unitName = user.desk ? titleCase(user.desk) + " Unit" : "All units";
  $("#who").textContent = user.name ? `${user.name} · ${unitName}` : `${user.email} · ${unitName}`;
  $("#db-label").textContent = user.admin ? "administrator" : unitName;

  applyPermissions(user);

  state.view = landingView(user);
  state.filter.desk = user.desk || "";
  selectView(state.view);
}

/** Show only the tabs this person can actually use. */
function applyPermissions(user) {
  const allowed = user.admin
    ? ["approvals", "overview", "requests", "content", "units", "courses", "accounts"]
    : ["requests"];

  for (const button of document.querySelectorAll(".nav-item")) {
    button.hidden = !allowed.includes(button.dataset.view);
  }

  // An admin who is also filling a unit role still sees the desk filter; a
  // unit officer never needs it, because the server pins them to their desk.
  state.canChooseDesk = Boolean(user.admin);
}

function titleCase(value) {
  return String(value || "").charAt(0).toUpperCase() + String(value || "").slice(1);
}

/**
 * Sign in.
 *
 * Bound to a click, not a form submit: a sandboxed preview pane blocks form
 * submission outright, and the user pressing "Sign in" would see nothing
 * happen. The form's submit event is still handled, so pressing Enter in a
 * normal browser works the same as before.
 */
async function submitSignin(form, button) {
  const status = $("#signin-status");
  // Read the two fields directly. FormData(form) needs form participation,
  // which a sandboxed pane can refuse; two inputs do not need it.
  const data = {
    email: String((form.querySelector("input[name=email]") || {}).value || "").trim(),
    password: String((form.querySelector("input[name=password]") || {}).value || "")
  };

  button.disabled = true;
  button.textContent = "Signing in…";
  status.textContent = "";
  status.className = "form-status";

  try {
    const result = await api("session", { method: "POST", body: JSON.stringify(data) });
    holdToken(result.token);
    form.reset();
    showApp(result.user);
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";
  } finally {
    button.disabled = false;
    button.textContent = "Sign in";
  }
}

/* --- Forgot password ------------------------------------------------------ */

/** What is in the address bar, if anything: `?reset=<token>`. */
function resetTokenFromAddress() {
  try {
    const match = location.search.match(/[?&]reset=([A-Za-z0-9]+)/);
    return match ? match[1] : "";
  } catch {
    return "";
  }
}

let activeResetToken = "";

/**
 * Open the reset card for a token.
 *
 * The page asks the server whether the link is still good before showing a
 * password field. A dead link says so straight away rather than letting the
 * person type a new password twice and then be refused.
 */
async function openReset(token) {
  activeResetToken = token;
  showCard("reset");
  const status = $("#reset-status");
  const submit = $("#reset-submit");
  const who = $("#reset-who");
  status.textContent = "Checking the link…";
  status.className = "form-status";
  submit.disabled = true;

  try {
    const answer = await api(`reset/${encodeURIComponent(token)}`);
    if (!answer.valid) {
      status.textContent = answer.reason || "That link is not valid. Ask for a new one.";
      status.className = "form-status is-error";
      submit.disabled = true;
      return;
    }
    who.textContent = `Choose a new password for ${answer.email}. You will use it the next time you sign in.`;
    status.textContent = "";
    submit.disabled = false;
    $("#reset-password").focus();
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";
  }
}

on("#show-forgot", "click", (event) => {
  // The link carries href="?view=forgot" so it works before the script loads.
  // Once the script is running, take over: no navigation, no reload.
  event.preventDefault();
  showForgetScreen();
});

/** Put the address bar in step, so a refresh reopens this screen. */
function setViewParam(view) {
  try {
    const url = new URL(location.href);
    if (view) url.searchParams.set("view", view);
    else url.searchParams.delete("view");
    history.replaceState(null, "", url.toString());
  } catch { /* a sandboxed pane may refuse; the screen still changed */ }
}

function showForgetScreen() {
  showCard("forgot");
  setViewParam("forgot");
  const status = $("#forgot-status");
  if (status) {
    status.textContent = "";
    status.className = "form-status";
  }
}
on("#forgot-back", "click", () => { setViewParam(""); showCard("signin"); });
on("#reset-back", "click", () => {
  // Drop the token from the address so a refresh does not reopen a spent link.
  try {
    const url = new URL(location.href);
    url.searchParams.delete("reset");
    history.replaceState(null, "", url.toString());
  } catch { /* fine */ }
  activeResetToken = "";
  showCard("signin");
});

async function submitForgot(form, button) {
  const status = $("#forgot-status");
  const email = String((form.querySelector("input[name=email]") || {}).value || "").trim();

  if (!email) {
    status.textContent = "Enter the email address you registered with.";
    status.className = "form-status is-error";
    return;
  }

  button.disabled = true;
  button.textContent = "Sending…";
  status.textContent = "";
  status.className = "form-status";
  try {
    const answer = await api("forgot", { method: "POST", body: JSON.stringify({ email }) });
    status.textContent = answer.message;
    status.className = "form-status is-ok";
    form.reset();
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";
  } finally {
    button.disabled = false;
    button.textContent = "Send the link";
  }
}

on("#forgot-submit", "click", (event) => {
  event.preventDefault();
  submitForgot($("#forgot-form"), event.currentTarget);
});
on("#forgot-form", "submit", (event) => {
  event.preventDefault();
  submitForgot(event.currentTarget, $("#forgot-submit"));
});

async function submitReset(button) {
  const status = $("#reset-status");
  const password = $("#reset-password").value;
  const confirm = $("#reset-confirm").value;

  if (password.length < 10) {
    status.textContent = "Use a password of at least 10 characters.";
    status.className = "form-status is-error";
    return;
  }
  if (password !== confirm) {
    status.textContent = "The two passwords do not match.";
    status.className = "form-status is-error";
    return;
  }
  if (!activeResetToken) {
    status.textContent = "That link is not valid. Ask for a new one.";
    status.className = "form-status is-error";
    return;
  }

  button.disabled = true;
  button.textContent = "Saving…";
  try {
    const answer = await api(`reset/${encodeURIComponent(activeResetToken)}`, {
      method: "POST",
      body: JSON.stringify({ password, confirm })
    });
    status.textContent = answer.message;
    status.className = "form-status is-ok";
    $("#reset-form").reset();
    activeResetToken = "";
    // The reset signed every session out, this tab included; go to sign-in.
    try {
      const url = new URL(location.href);
      url.searchParams.delete("reset");
      history.replaceState(null, "", url.toString());
    } catch { /* fine */ }
    setTimeout(() => showCard("signin"), 2500);
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";
  } finally {
    button.disabled = false;
    button.textContent = "Save the new password";
  }
}

on("#reset-submit", "click", (event) => {
  event.preventDefault();
  submitReset(event.currentTarget);
});

/* --- Registration form ---------------------------------------------------- */

/**
 * Show one card and hide the other.
 *
 * Both cards live inside `#signin`, which is the whole sign-in screen — the
 * element `showApp` hides once someone is in. So this toggles the two forms
 * inside it, never the container itself: hiding the container hid both cards,
 * and pressing "Register" appeared to do nothing.
 */
/**
 * Bind a click (or submit) handler to an element, tolerating its absence.
 *
 * These run at page load. If one line threw — an id renamed in the HTML, an
 * older cached copy of the page, a partial load — every binding after it would
 * silently never happen, and a button would sit there doing nothing while
 * looking perfectly normal. That is exactly the failure this screen must not
 * have. `on()` reports the problem and carries on.
 */
function on(selector, event, handler) {
  const node = document.querySelector(selector);
  if (!node) {
    console.error(`[cms] control not found: ${selector}`);
    return null;
  }
  node.addEventListener(event, handler);
  return node;
}

const CARDS = {
  signin: "#signin-form",
  register: "#register-form",
  forgot: "#forgot-form",
  reset: "#reset-form"
};

function showCard(which, focusSelector) {
  for (const [name, selector] of Object.entries(CARDS)) {
    const card = $(selector);
    if (card) card.hidden = name !== which;
  }
  const target = focusSelector || (which === "register" ? "#register-form input[name=name]"
    : which === "forgot" ? "#forgot-form input[name=email]"
    : which === "reset" ? "#reset-password"
    : "#signin-form input[name=email]");
  const field = document.querySelector(target);
  if (field) field.focus();
}

on("#show-register", "click", () => {
  showCard("register");
  setViewParam("register");
  $("#register-status").textContent = "";
  loadOffices();
});
on("#show-signin", "click", () => { setViewParam(""); showCard("signin"); });

let officesLoaded = false;
async function loadOffices() {
  if (officesLoaded) return;
  try {
    const data = await api("register");           // GET: the offices to offer
    const select = $("#register-office");
    for (const office of data.offices || []) {
      const option = document.createElement("option");
      option.value = office.id;
      option.textContent = office.label;
      select.append(option);
    }
    officesLoaded = true;
  } catch {
    /* The form still submits; the server validates the office it is sent. */
  }
}

async function submitRegister(form, button) {
  const status = $("#register-status");
  const data = {
    name: String((form.querySelector("input[name=name]") || {}).value || "").trim(),
    email: String((form.querySelector("input[name=email]") || {}).value || "").trim(),
    office: String((form.querySelector("select[name=office]") || {}).value || ""),
    password: String((form.querySelector("input[name=password]") || {}).value || "")
  };

  status.textContent = "";
  status.className = "form-status";

  if (!data.name || !data.email || !data.office || !data.password) {
    status.textContent = "Fill in every field, including the office you work in.";
    status.className = "form-status is-error";
    return;
  }
  if (data.password.length < 10) {
    status.textContent = "Use a password of at least 10 characters.";
    status.className = "form-status is-error";
    return;
  }

  button.disabled = true;
  button.textContent = "Sending…";
  try {
    const result = await api("register", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    // Not signed in — and that is the point. Say what happens next, and put
    // the sign-in card one click away so they are not left on a dead form.
    status.textContent =
      result.message || "Registration received. The director has to approve it before you can sign in.";
    status.className = "form-status is-ok";
    toast("Registration sent. The director has to approve it.");
    setTimeout(() => showCard("signin"), 4000);
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";
  } finally {
    button.disabled = false;
    button.textContent = "Request an account";
  }
}

on("#register-submit", "click", (event) => {
  event.preventDefault();
  submitRegister($("#register-form"), event.currentTarget);
});
on("#register-form", "submit", (event) => {
  event.preventDefault();
  submitRegister(event.currentTarget, $("#register-submit"));
});

on("#signin-submit", "click", (event) => {
  event.preventDefault();
  const form = $("#signin-form");
  submitSignin(form, event.currentTarget);
});

// Enter inside the form, where form submission is permitted.
on("#signin-form", "submit", (event) => {
  event.preventDefault();
  submitSignin(event.currentTarget, $("#signin-submit"));
});

on("#signout", "click", async () => {
  try {
    await api("session", { method: "DELETE" });
  } catch {
    /* Signing out locally is enough even if the call fails. */
  }
  holdToken("");
  showSignin("");
  state.user = null;
});

/* --- Navigation ----------------------------------------------------------- */

const VIEW_META = {
  approvals: { title: "Approvals", lede: "Requests waiting for the director before they reach a unit." },
  overview: { title: "Overview", lede: "What needs attention across the site." },
  requests: { title: "Requests", lede: "Requests sent to your unit." },
  content: { title: "Content", lede: "Every editable word on the public site." },
  units: { title: "Units", lede: "The nine teams listed on the home page." },
  courses: { title: "Training", lede: "Courses, fees and durations." },
  accounts: { title: "Staff", lede: "Who can sign in, and which unit they answer for." }
};

const VIEW_NODES = {
  approvals: "#view-approvals",
  overview: "#view-overview",
  requests: "#view-requests",
  content: "#view-content",
  units: "#view-units",
  courses: "#view-courses",
  accounts: "#view-accounts"
};

/** Switch to a view, updating the nav, the heading and the panel. */
function selectView(view) {
  state.view = view;

  for (const button of document.querySelectorAll(".nav-item")) {
    button.classList.toggle("is-active", button.dataset.view === view);
  }
  for (const [name, selector] of Object.entries(VIEW_NODES)) {
    const node = $(selector);
    if (node) node.hidden = name !== view;
  }

  const meta = VIEW_META[view] || VIEW_META.requests;
  $("#view-title").textContent = meta.title;
  $("#view-lede").textContent = meta.lede;

  loadView(view);
}

document.querySelectorAll(".nav-item").forEach((button) => {
  button.addEventListener("click", () => selectView(button.dataset.view));
});

async function loadView(view) {
  try {
    if (view === "approvals") await renderApprovals();
    else if (view === "overview") await renderOverview();
    else if (view === "requests") await renderRequests();
    else if (view === "content") await renderContent();
    else if (view === "units") await renderCollections("units");
    else if (view === "courses") await renderCollections("courses");
    else if (view === "accounts") await renderAccounts();
  } catch (error) {
    toast(error.message, "error");
  }
}

/* --- Approvals ------------------------------------------------------------ */

/**
 * The director's queue.
 *
 * Two things wait here: new meeting bookings, and anything at "new" that will
 * later belong to a unit. The meetings are listed first and in full, because
 * approving one is the only thing that lets a unit start work on it.
 *
 * Each row can be opened to read the request properly, but the quick decision
 * is right here — a director clearing a morning's requests should not have to
 * open seven panels.
 */
async function renderApprovals() {
  const view = $("#view-approvals");
  view.innerHTML = "";

  const data = await api("requests?status=new");

  // Only what is genuinely waiting on the director. A portal ticket appears in
  // the Requests queue too; here it is listed because the director is the one
  // who sends it on.
  const rows = (data.requests || []).filter((row) => row.status === "new");

  view.append(
    el("div", { class: "approvals-head" },
      el("p", { class: "lede", text: rows.length
        ? `${rows.length} request${rows.length === 1 ? "" : "s"} waiting for you. Approving a meeting sends it to the Innovation Unit.`
        : "No requests are waiting for you." }),
      el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Refresh", onclick: () => renderApprovals() })
    )
  );

  // A registration is not a row in the requests table — it is a person waiting
  // in the staff table — so it is fetched separately. Do it first, because the
  // "queue is clear" line below has to know whether anything is waiting at all.
  const { pending, choices: unitChoices } = await fetchPendingRegistrations();

  if (!rows.length && !pending.length) {
    view.append(el("div", { class: "empty", text: "The queue is clear." }));
    return;
  }

  // Meetings first: they are time-bound, and a slot is held by nothing until
  // the director approves and the unit accepts.
  const meetings = rows.filter((row) => row.kind === "meeting-booking");
  const others = rows.filter((row) => row.kind !== "meeting-booking");

  if (meetings.length) {
    view.append(el("h2", { class: "approvals-group", text: "Meeting requests" }));
    for (const row of meetings) view.append(renderApprovalRow(row));
  }
  if (others.length) {
    view.append(el("h2", { class: "approvals-group", text: "Other requests" }));
    for (const row of others) view.append(renderApprovalRow(row));
  }
  // People asking for an account. The director is the one who says yes, so
  // they belong on this screen, not buried under Staff.
  if (pending.length) renderRegistrations(view, pending, unitChoices);
}

/**
 * Registrations waiting for the director.
 *
 * Two decisions matter here and the director makes both: whether this person
 * gets in, and which unit they answer for. The second one is offered because a
 * person usually knows the office they sit in but not the name this system
 * files it under.
 */
/**
 * Ask for the people waiting, and for the list of units to put beside them.
 *
 * The server sends both because it is the one that knows the units. An earlier
 * version read the units from `state.collections`, which is only filled when
 * the Units screen is opened — so on a fresh sign-in the picker below held one
 * entry, "Director", and every approval handed out admin rights.
 */
async function fetchPendingRegistrations() {
  try {
    const data = await api("registrations");
    return { pending: data.pending || [], choices: data.choices || [] };
  } catch {
    return { pending: [], choices: [] }; // not an admin, or screen unavailable
  }
}

function renderRegistrations(view, pending, unitChoices) {
  if (!pending.length) return;

  view.append(
    el("h2", { class: "approvals-group", text: `New accounts (${pending.length})` }),
    el("p", { class: "lede", text: "Each person asked to join. Choose the unit they answer for, then approve." })
  );

  // Straight from the server: the director's office first, then every unit.
  // Never fall back to a one-entry list — that is how an officer ended up
  // being approved as an administrator during testing.
  const choices = unitChoices.length
    ? unitChoices
    : [{ id: "", label: "No units available — check the database", role: "editor" }];

  for (const person of pending) {
    const card = el("article", { class: "approval-card" });
    card.append(
      el("div", { class: "approval-main" },
        el("h3", { text: person.name || person.email }),
        el("p", { class: "approval-meta", text: `${person.email} · asked for ${person.askedForLabel || person.askedFor || "—"}` })
      )
    );

    const select = el("select", { class: "input", "aria-label": `Unit for ${person.email}` });
    for (const choice of choices) {
      select.append(el("option", { value: choice.id, text: choice.label }));
    }
    // Set the value *after* the options are in the element. Marking an option
    // `.selected` before appending it is discarded when the select is inserted,
    // which left "Director" first in the list and preselected — and a director
    // clicking Approve would have granted admin rights by accident. It did,
    // once, during testing.
    select.value = choices.some((c) => c.id === person.askedFor) ? person.askedFor : choices[0] ? choices[0].id : "";

    // Say out loud what approving will do, so the picker cannot be misread.
    const willGrant = el("p", { class: "approval-meta" });
    const describeGrant = () => {
      const chosen = choices.find((c) => c.id === select.value);
      willGrant.textContent = chosen && chosen.role === "admin"
        ? "Approving gives this person the director's access — every unit."
        : `Approving gives access to ${chosen ? chosen.label : "that unit"} only.`;
    };
    describeGrant();
    select.addEventListener("change", describeGrant);

    const actions = el("div", { class: "approval-actions" });
    const approve = el("button", {
      class: "btn btn-primary btn-small",
      type: "button",
      text: "Approve",
      onclick: async () => {
        if (!select.value) {
          toast("Choose a unit before approving.", "error");
          return;
        }
        approve.disabled = true;
        try {
          const chosen = choices.find((c) => c.id === select.value) || {};
          await api(`registrations/${encodeURIComponent(person.id)}/approve`, {
            method: "POST",
            body: JSON.stringify({ role: chosen.role || "editor", desk: select.value })
          });
          toast(`${person.email} can now sign in.`);
          renderApprovals();
        } catch (error) {
          toast(error.message, "error");
          approve.disabled = false;
        }
      }
    });
    const reject = el("button", {
      class: "btn btn-quiet btn-small",
      type: "button",
      text: "Refuse",
      onclick: async () => {
        reject.disabled = true;
        try {
          await api(`registrations/${encodeURIComponent(person.id)}/reject`, { method: "POST", body: "{}" });
          toast(`${person.email} was refused.`);
          renderApprovals();
        } catch (error) {
          toast(error.message, "error");
          reject.disabled = false;
        }
      }
    });

    // `willGrant` sits directly under the picker it describes; the buttons go
    // in their own row.
    actions.append(approve, reject);
    card.append(select, willGrant, actions);
    view.append(card);
  }
}

/** One request, with the decision beside it. */
function renderApprovalRow(request) {
  const payload = request.payload || {};
  const when = payload.dateLabel && payload.timeLabel
    ? `${payload.dateLabel} · ${payload.timeLabel}`
    : [payload.date, payload.timeLabel || payload.time].filter(Boolean).join(" · ");

  const row = el("div", { class: "approval" });

  row.append(
    el("div", { class: "approval-main" },
      el("p", { class: "request-title", text: request.title }),
      el("p", { class: "request-meta" },
        el("span", { text: request.who }),
        el("span", { text: request.desk }),
        ...(when ? [el("span", { text: when })] : [])
      ),
      ...(payload.description ? [el("p", { class: "approval-detail", text: payload.description })] : []),
      ...(payload.department ? [el("p", { class: "approval-detail", text: payload.department })] : [])
    )
  );

  const actions = el("div", { class: "approval-actions" });
  const open = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Open", onclick: () => openRequest(request.id) });
  actions.append(open);

  const isMeeting = request.kind === "meeting-booking";

  // A portal ticket needs no bridge and no Zoom: approving it simply releases
  // it to the Portal Unit. It is a status change inside the CMS.
  if (!isMeeting) {
    const release = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Send to unit" });
    release.addEventListener("click", async () => {
      release.disabled = true;
      try {
        await api(`requests/${encodeURIComponent(request.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "in-progress" })
        });
        await api(`requests/${encodeURIComponent(request.id)}/events`, {
          method: "POST",
          body: JSON.stringify({ kind: "approved", detail: `approved by the director · released to the ${request.desk} unit` })
        }).catch(() => {});
        toast(`${request.id} released to the ${request.desk} unit.`);
        await renderApprovals();
      } catch (error) {
        toast(error.message, "error");
        release.disabled = false;
      }
    });
    actions.append(release);
    row.append(actions);
    return row;
  }

  if (state.bridge && state.bridge.ready === false) {
    actions.append(el("span", { class: "approval-blocked", text: "Decisions are switched off — see the request for why." }));
  } else if (isMeeting) {
    const approve = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Approve" });
    const decline = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Decline" });

    approve.addEventListener("click", async () => {
      approve.disabled = true;
      decline.disabled = true;
      try {
        await api(`requests/${encodeURIComponent(request.id)}/decision`, {
          method: "POST",
          body: JSON.stringify({ action: "approve" })
        });
        toast(`${request.id} approved — it is now in the Innovation Unit's queue.`);
        await renderApprovals();
      } catch (error) {
        toast(error.message, "error");
        approve.disabled = false;
        decline.disabled = false;
      }
    });

    decline.addEventListener("click", async () => {
      const reason = window.prompt("Why is this request being declined? The client will read this.");
      if (reason === null) return;
      approve.disabled = true;
      decline.disabled = true;
      try {
        await api(`requests/${encodeURIComponent(request.id)}/decision`, {
          method: "POST",
          body: JSON.stringify({ action: "decline", note: reason, notify: true })
        });
        toast(`${request.id} declined and the client told.`);
        await renderApprovals();
      } catch (error) {
        toast(error.message, "error");
        approve.disabled = false;
        decline.disabled = false;
      }
    });

    actions.append(approve, decline);
  } else {
    actions.append(el("span", { class: "approval-blocked", text: "Open to review." }));
  }

  row.append(actions);
  return row;
}

/* --- Overview ------------------------------------------------------------- */

async function renderOverview() {
  const view = $("#view-overview");
  view.innerHTML = "";
  const data = await api("overview");

  if (!data.database.ok) {
    view.append(
      el("div", { class: "card" },
        el("h2", { text: "Database not reachable" }),
        el("p", { class: "lede", text: data.database.reason || "The database did not answer." })
      )
    );
  }

  const totals = data.totals || {};
  const stats = el("div", { class: "grid-3" });
  for (const [status, label] of [["new", "New"], ["approved", "Approved"], ["accepted", "Accepted"], ["sent", "Sent"], ["declined", "Declined"]]) {
    stats.append(
      el("div", { class: "stat" },
        el("p", { class: "stat-value", text: String(totals[status] || 0) }),
        el("p", { class: "stat-label", text: label })
      )
    );
  }
  view.append(stats);

  const byDesk = el("div", { class: "card" }, el("h2", { text: "By desk" }));
  const rows = Object.entries(data.counts || {});
  if (!rows.length) {
    byDesk.append(el("p", { class: "lede", text: "No requests yet." }));
  } else {
    for (const [desk, counts] of rows.sort()) {
      const line = Object.entries(counts).map(([status, n]) => `${n} ${status}`).join(" · ");
      byDesk.append(
        el("div", { class: "request-row is-static" },
          el("div", {}, el("p", { class: "request-title", text: desk })),
          el("p", { class: "request-meta", text: line })
        )
      );
    }
  }
  view.append(byDesk);

  view.append(
    el("div", { class: "card" },
      el("h2", { text: "System" }),
      el("p", { class: "lede", text: `Database: ${data.database.label}` }),
      el("p", { class: "lede", text: `Editor accounts: ${data.editors}` })
    )
  );
}

/* --- Requests ------------------------------------------------------------- */

const DESKS = ["", "portal", "innovation", "website", "webometrics", "customer", "training", "networking", "hardware", "software"];

async function renderRequests() {
  const view = $("#view-requests");
  view.innerHTML = "";

  // Two compact selects rather than nineteen chips: on a phone the chips took
  // four rows before a single request could be seen.
  const deskSelect = el("select", { name: "desk" });
  for (const desk of DESKS) {
    const option = el("option", { value: desk, text: desk || "All desks" });
    if (state.filter.desk === desk) option.selected = true;
    deskSelect.append(option);
  }
  deskSelect.addEventListener("change", () => {
    state.filter.desk = deskSelect.value;
    renderRequests();
  });

  const statusSelect = el("select", { name: "status" });
  for (const status of ["", "new", "approved", "accepted", "sent", "declined", "in-progress", "closed"]) {
    const option = el("option", { value: status, text: status || "Any status" });
    if (state.filter.status === status) option.selected = true;
    statusSelect.append(option);
  }
  statusSelect.addEventListener("change", () => {
    state.filter.status = statusSelect.value;
    renderRequests();
  });

  // A unit officer is pinned to their own unit by the server, so a desk picker
  // would be a control that cannot change anything. Name the unit instead.
  const filters = el("div", { class: "filters" });
  if (state.canChooseDesk) {
    filters.append(el("label", { class: "filter-field" }, "Desk", deskSelect));
  } else {
    filters.append(
      el("div", { class: "filter-field" },
        el("span", { class: "filter-label", text: "Showing" }),
        el("p", { class: "filter-pinned", text: `${titleCase(state.user.desk)} Unit only` })
      )
    );
  }
  filters.append(el("label", { class: "filter-field" }, "Status", statusSelect));
  view.append(filters);

  const query = new URLSearchParams();
  if (state.filter.desk) query.set("desk", state.filter.desk);
  if (state.filter.status) query.set("status", state.filter.status);

  const data = await api(`requests${query.toString() ? `?${query}` : ""}`);
  state.requests = data.requests;

  if (!data.requests.length) {
    view.append(el("div", { class: "empty", text: state.canChooseDesk
      ? "No requests match this filter."
      : `Nothing has come to the ${titleCase(state.user.desk)} Unit yet.` }));
    return;
  }

  for (const request of data.requests) {
    view.append(
      el("button", {
        class: "request-row",
        type: "button",
        onclick: () => openRequest(request.id)
      },
        el("div", {},
          el("p", { class: "request-title", text: request.title }),
          el("p", { class: "request-meta" },
            el("span", { text: request.who }),
            el("span", { text: request.desk }),
            el("span", { text: new Date(request.createdAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) })
          )
        ),
        el("span", { class: `badge badge-${request.status}`, text: request.status })
      )
    );
  }
}

/** Payload keys that are already shown above, or that mean nothing to a reader. */
const SKIP_FIELDS = new Set([
  "id", "kind", "to", "note", "createdAt", "decidedAt", "issueId", "issueLabel",
  "meetingType", "messages", "status", "fullName", "name", "email", "personalEmail",
  // The approval chain is drawn as steps above, with who did what and when.
  // Printing the same facts again as rows is noise.
  "decision", "approvedBy", "approvedAt", "acceptedBy", "acceptedAt",
  "sentBy", "sentAt", "zoomStatus", "zoomError", "zoomJoinUrl", "zoomMeetingId",
  "zoomPassword", "zoomRoom", "date", "timeLabel"
]);

const FIELD_LABELS = {
  fullName: "Full name",
  registrationNumber: "Registration number",
  programme: "Programme",
  department: "Department",
  faculty: "Faculty",
  level: "Level",
  gender: "Gender",
  phone: "Phone",
  email: "Email",
  description: "What they wrote",
  paymentStatus: "Payment",
  payment: "Payment",
  outcome: "Outcome",
  issueLabel: "Issue",
  meetingTypeLabel: "Meeting type",
  dateLabel: "Date",
  timeLabel: "Time",
  location: "Location",
  zoomJoinUrl: "Zoom link",
  zoomMeetingId: "Zoom meeting",
  purpose: "Purpose",
  message: "Message",
  reason: "Reason",
  visitWhen: "Preferred time to visit",
  serviceLabel: "Service"
};

/** "zoomJoinUrl" -> "Zoom join url" */
function titleise(key) {
  const spaced = String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

/**
 * The accept/decline card for a meeting booking.
 *
 * Three states, and it is honest about which one it is in:
 *
 *   undecided  two buttons, plus a message box and a notify tick
 *   deciding   buttons disabled with what is happening spelled out
 *   decided    the outcome, including whether Zoom really created a meeting
 *
 * The Zoom result is reported separately from the decision, because they can
 * differ: a booking can be accepted while Zoom refuses, and an officer who is
 * told "accepted" without that distinction would promise the client a link
 * that does not exist.
 */
/**
 * The booking card: the approval chain, as steps.
 *
 *   new        the director approves  →  moves to the Innovation Unit
 *   approved   the unit accepts       →  Zoom creates the meeting
 *   accepted   the unit presses Send  →  the client receives the link
 *   sent       done
 *
 * Every step is done by the person whose job it is, and the card only offers
 * the step that is actually next. A unit officer looking at a "new" request
 * sees why they cannot act yet rather than a button that would fail.
 */
function renderBookingCard(request) {
  const card = el("div", { class: "card booking-card" });
  const payload = request.payload || {};
  const isAdmin = Boolean(state.user && state.user.admin);

  const slot = payload.dateLabel && payload.timeLabel
    ? `${payload.dateLabel} · ${payload.timeLabel}`
    : [payload.date, payload.timeLabel || payload.time].filter(Boolean).join(" · ");
  card.append(el("h3", { text: "Booking" }));
  card.append(el("p", { class: "lede", text: slot || "Time frame not recorded on this request." }));

  // --- the chain, so anyone can see where this request has got to
  card.append(renderChain(request));

  // --- declined ends here
  if (request.status === "declined") {
    card.append(
      el("p", { class: "booking-note is-error" },
        el("strong", { text: "Declined. " }),
        el("span", { text: payload.decidedBy ? `${payload.decidedBy} · ${new Date(payload.decidedAt).toLocaleString("en-GB")}. ` : "" }),
        el("span", { text: "The block is free and the client was told." })
      )
    );
    return card;
  }

  // --- the Zoom result, once a meeting exists
  if (payload.zoomStatus === "created" && payload.zoomJoinUrl) {
    card.append(
      el("p", { class: "booking-note is-good", text: `Zoom meeting created${payload.zoomMeetingId ? ` (${payload.zoomMeetingId})` : ""}.` })
    );
    card.append(
      el("p", { class: "booking-note" },
        el("span", { text: "Link: " }),
        el("a", { href: payload.zoomJoinUrl, target: "_blank", rel: "noopener noreferrer", text: payload.zoomJoinUrl })
      )
    );
    if (payload.zoomPassword) {
      card.append(el("p", { class: "booking-note", text: `Passcode: ${payload.zoomPassword}` }));
    }
  } else if (payload.zoomStatus === "cancellation-failed") {
    // The booking was released but Zoom would not delete the room. That link
    // still works, so it is the one thing on this card that must not be missed.
    card.append(
      el("p", {
        class: "booking-note is-error",
        text: "Released, but Zoom would not cancel the meeting. The room is still open — cancel it by hand in Zoom."
      })
    );
  } else if (["accepted", "sent"].includes(request.status) && payload.zoomStatus !== "created") {
    card.append(
      el("p", { class: "booking-note is-warn", text: "The room is held, but Zoom did not create a meeting. There is no link to send." })
    );
    if (payload.zoomError) {
      card.append(el("p", { class: "booking-note is-error", text: `Zoom said: ${payload.zoomError}` }));
    }
  }

  if (state.bridge && state.bridge.ready === false) {
    card.append(el("p", { class: "booking-note is-warn", text: state.bridge.reason }));
    return card;
  }

  // --- the next step, for whoever may take it
  const step = {
    new: { action: "approve", owner: "director", label: "Approve & send to Innovation Unit", note: "Message for the record (the client is not emailed yet)" },
    approved: { action: "accept", owner: "unit", label: "Accept & create Zoom", note: "Message to the client — they read this when you send the link" },
    accepted: { action: "send", owner: "unit", label: "Send link to the client", note: "Message to send with the link" },
    sent: null
  }[request.status];

  if (!step) {
    card.append(el("p", { class: "booking-note is-good", text: `The link was sent to ${request.contact || "the client"} on ${payload.sentAt ? new Date(payload.sentAt).toLocaleString("en-GB") : "record"}${payload.sentBy ? ` by ${payload.sentBy}` : ""}.` }));
    return card;
  }

  // Who is looking at a step that is not theirs? Say so plainly.
  const mayAct = step.action === "approve" ? isAdmin : true;
  if (!mayAct) {
    card.append(
      el("p", { class: "booking-note is-warn", text: "This request is waiting for the director to approve it. It will appear in your unit's queue once it has been approved." })
    );
    return card;
  }

  const note = el("textarea", { name: "decision-note", placeholder: step.note });
  const status = el("p", { class: "form-status", role: "status", "aria-live": "polite" });

  const primary = el("button", { class: "btn btn-primary", type: "button", text: step.label });
  const decline = el("button", { class: "btn btn-quiet", type: "button", text: request.status === "accepted" ? "Release" : "Decline" });

  async function run(action) {
    primary.disabled = true;
    decline.disabled = true;
    status.className = "form-status";
    status.textContent =
      action === "approve" ? "Approving and sending to the Innovation Unit…"
      : action === "accept" ? "Asking the website to hold the room and create the Zoom meeting…"
      : action === "send" ? "Emailing the link to the client…"
      : "Declining…";

    try {
      const result = await api(`requests/${encodeURIComponent(request.id)}/decision`, {
        method: "POST",
        body: JSON.stringify({ action, note: note.value, notify: true })
      });

      const parts = [];
      if (action === "approve") parts.push("Approved. The request is now in the Innovation Unit's queue.");
      if (action === "accept") {
        const zoom = result.zoom || {};
        parts.push("Accepted.");
        if (zoom.created) parts.push("Zoom created the meeting — the link is ready to send.");
        else if (zoom.configured === false) parts.push("Zoom is not configured, so no meeting was created.");
        else parts.push(`Zoom did not create the meeting: ${zoom.error || "no reason given"}`);
      }
      if (action === "send") parts.push(result.emailed ? "The link has been emailed to the client." : "The link could not be emailed.");
      if (action === "decline") parts.push("Declined.");

      toast(parts.join(" "), action === "accept" && result.zoom && result.zoom.created === false ? "error" : "");
      await openRequest(request.id);
      if (state.view === "requests") renderRequests();
    } catch (error) {
      status.className = "form-status is-error";
      status.textContent = error.message;
      primary.disabled = false;
      decline.disabled = false;
    }
  }

  primary.addEventListener("click", () => run(step.action));
  decline.addEventListener("click", () => {
    const releaseWarning =
      request.status === "accepted" || request.status === "sent"
        ? " The Zoom meeting will be cancelled. If you have already sent the client the link, tell them."
        : "";
    if (!window.confirm(`Decline this request?${releaseWarning}`)) return;
    run("decline");
  });

  card.append(
    el("label", {}, "Note", note),
    el("div", { class: "button-row" }, primary, decline),
    status
  );
  return card;
}

/** new → approved → accepted → sent, as four chips with the current one lit. */
function renderChain(request) {
  const order = ["new", "approved", "accepted", "sent"];
  const labels = { new: "New", approved: "Director approved", accepted: "Unit accepted", sent: "Link sent" };
  const current = order.indexOf(request.status);
  const chain = el("div", { class: "chain" });
  order.forEach((state, index) => {
    const done = current > index || request.status === "sent";
    const isNow = current === index;
    chain.append(
      el("span", {
        class: `chain-step${done ? " is-done" : ""}${isNow ? " is-now" : ""}`,
        text: labels[state]
      })
    );
    if (index < order.length - 1) chain.append(el("span", { class: "chain-arrow", "aria-hidden": "true", text: "→" }));
  });
  if (request.status === "declined") {
    chain.append(el("span", { class: "chain-step is-error", text: "Declined" }));
  }
  return chain;
}

async function openRequest(id) {
  state.detailId = id;
  const existing = $(".detail");
  if (existing) existing.remove();

  const data = await api(`requests/${encodeURIComponent(id)}`);
  const request = data.request;

  const panel = el("div", { class: "detail-panel" });
  panel.append(
    el("div", { class: "detail-head" },
      el("div", {},
        el("h2", { text: request.title }),
        el("p", { class: "lede", text: `${request.id} · ${request.desk}` })
      ),
      el("button", {
        class: "btn btn-quiet btn-small",
        type: "button",
        text: "Close",
        onclick: () => $(".detail")?.remove()
      })
    )
  );

  const fields = el("dl", { class: "fields" });
  const push = (label, value) => {
    if (value === undefined || value === null || value === "") return;
    fields.append(el("div", { class: "field" },
      el("dt", { text: label }),
      el("dd", { text: String(value) })
    ));
  };
  push("Person", request.who);
  push("Contact", request.contact);
  push("Status", request.status);
  push("Submitted", new Date(request.createdAt).toLocaleString("en-GB"));
  push("Updated", new Date(request.updatedAt).toLocaleString("en-GB"));

  // Every remaining field of the payload, so nothing is hidden from staff.
  // Field names are spelled out; empty lists and the ids already shown at the
  // top are left out rather than printed as noise.
  for (const [key, value] of Object.entries(request.payload || {})) {
    if (SKIP_FIELDS.has(key)) continue;
    if (key === "student" && value && typeof value === "object") {
      for (const [inner, innerValue] of Object.entries(value)) push(FIELD_LABELS[inner] ? `Student ${FIELD_LABELS[inner].toLowerCase()}` : titleise(inner), innerValue);
      continue;
    }
    if (value === null || value === undefined || value === "") continue;
    if (Array.isArray(value) && !value.length) continue;
    if (typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length) continue;
    // Some forms copy the purpose into the description when no notes were
    // written. Showing it twice tells the reader nothing.
    if (key === "description" && value === request.payload.purpose) continue;
    // "09:00" and "9am – 1pm" are the same fact in two shapes; one is enough.
    if (key === "time" && request.payload.timeLabel) continue;
    if (key === "meetingType" && request.payload.meetingTypeLabel) continue;
    // A raw ISO timestamp tells a reader nothing; show a readable time.
    const shown =
      /At$/.test(key) && typeof value === "string" && !Number.isNaN(Date.parse(value))
        ? new Date(value).toLocaleString("en-GB")
        : typeof value === "object"
          ? JSON.stringify(value)
          : value;
    push(FIELD_LABELS[key] || titleise(key), shown);
  }
  panel.append(fields);

  // A booking is decided, not merely re-labelled: accepting creates the Zoom
  // meeting and emails the client. That card goes above the status menu, and
  // the status menu hides the two states only the website can produce.
  const booking = request.kind === "meeting-booking";
  if (booking) panel.append(renderBookingCard(request));

  const statusSelect = el("select", { name: "status" });
  // accepted / declined belong to the booking card: they are produced by the
  // server when the decision really happened, and are not a label an officer
  // can type. So the menu never contains them — not even as the current value,
  // which would let a save overwrite a real decision with a review state
  // without touching Zoom or the client's inbox.
  const options = ["new", "in-progress", "closed"];
  for (const status of options) {
    const option = el("option", { value: status, text: status });
    if (request.status === status) option.selected = true;
    statusSelect.append(option);
  }
  if (booking && ["accepted", "declined"].includes(request.status)) {
    // Name the real state beside the menu, which starts on a review state and
    // only writes if the officer actually chooses one.
    statusSelect.value = "in-progress";
    statusSelect.dataset.current = request.status;
  }

  const note = el("textarea", { name: "note", placeholder: "Internal note — not sent to anyone." });
  note.value = request.note || "";

  const saveButton = el("button", { class: "btn btn-primary", type: "button", text: "Save changes" });
  saveButton.addEventListener("click", async () => {
    saveButton.disabled = true;
    try {
      await api(`requests/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: statusSelect.value, note: note.value })
      });
      toast("Saved.");
      await openRequest(id);
      if (state.view === "requests") renderRequests();
    } catch (error) {
      toast(error.message, "error");
    } finally {
      saveButton.disabled = false;
    }
  });

  panel.append(
    el("div", { class: "card" },
      el("label", {}, "Status", statusSelect),
      el("label", {}, "Internal note", note),
      saveButton
    )
  );

  const timeline = el("div", { class: "timeline" }, el("h3", { text: "History" }));
  if (!data.events.length) {
    timeline.append(el("p", { class: "lede", text: "No history yet." }));
  } else {
    for (const event of data.events.slice().reverse()) {
      timeline.append(
        el("div", { class: "timeline-item" },
          el("time", { text: new Date(event.at).toLocaleString("en-GB") }),
          el("span", { text: `${event.kind} — ${event.detail} (${event.author})` })
        )
      );
    }
  }
  panel.append(timeline);

  const overlay = el("div", {
    class: "detail",
    role: "dialog",
    "aria-modal": "true",
    onclick: (event) => { if (event.target === overlay) overlay.remove(); }
  }, panel);
  document.body.append(overlay);
}

/* --- Content -------------------------------------------------------------- */

const PAGE_LABELS = { home: "Home page", training: "Training page", global: "Site-wide" };

async function renderContent() {
  const view = $("#view-content");
  view.innerHTML = "";

  const data = await api("content");
  state.content = data.blocks;

  const groups = new Map();
  for (const block of data.blocks) {
    if (!groups.has(block.page)) groups.set(block.page, []);
    groups.get(block.page).push(block);
  }

  for (const [page, blocks] of [...groups.entries()].sort()) {
    const group = el("div", { class: "page-group" },
      el("h2", { text: PAGE_LABELS[page] || page })
    );
    for (const block of blocks) group.append(renderBlock(block));
    view.append(group);
  }

  if (!data.blocks.length) {
    view.append(el("div", { class: "empty", text: "No content blocks yet." }));
  }
}

/** Blocks the server generates from other data: shown, but not editable. */
const DERIVED_KEYS = new Set(["training.caption"]);

function renderBlock(block) {
  const card = el("div", { class: "block" });
  const status = el("p", { class: "form-status" });

  if (DERIVED_KEYS.has(block.key)) {
    card.append(
      el("div", { class: "card-head" },
        el("div", {},
          el("h3", { text: block.label }),
          el("p", { class: "lede", text: block.hint || "Built automatically from other content." }),
          el("span", { class: "block-key", text: block.key })
        ),
        el("span", { class: "badge badge-muted", text: "Automatic" })
      ),
      el("p", { class: "lede", text: block.value })
    );
    return card;
  }

  const field = block.kind === "textarea"
    ? el("textarea", { name: "value" })
    : el("input", { name: "value", type: "text" });
  field.value = block.value;

  const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Save" });
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await api(`content/${encodeURIComponent(block.key)}`, {
        method: "PUT",
        body: JSON.stringify({ value: field.value })
      });
      block.value = field.value;
      setSaveState(`Saved “${block.label}”.`);
    } catch (error) {
      status.textContent = error.message;
      status.className = "form-status is-error";
    } finally {
      save.disabled = false;
    }
  });

  const publish = el("button", {
    class: `btn btn-quiet btn-small`,
    type: "button",
    text: block.published ? "Published" : "Hidden",
    onclick: async () => {
      try {
        await api(`content/${encodeURIComponent(block.key)}`, {
          method: "PUT",
          body: JSON.stringify({ published: !block.published })
        });
        block.published = !block.published;
        publish.textContent = block.published ? "Published" : "Hidden";
        toast(block.published ? "Published." : "Hidden from the site.");
      } catch (error) {
        toast(error.message, "error");
      }
    }
  });

  card.append(
    el("div", { class: "block-head" },
      el("div", {},
        el("h3", { text: block.label }),
        block.hint ? el("p", { class: "lede", text: block.hint }) : null,
        el("span", { class: "block-key", text: block.key })
      ),
      el("div", { class: "block-actions" }, publish, save)
    ),
    field,
    status
  );
  return card;
}

/* --- Staff accounts ------------------------------------------------------ */

/**
 * Who can sign in, and which unit each person answers for. Admin only — the
 * server refuses these routes to anyone else, so this view simply never
 * appears for a unit officer.
 */
async function renderAccounts() {
  const view = $("#view-accounts");
  view.innerHTML = "";

  const data = await api("accounts");
  const units = await api("units").catch(() => ({ units: [] }));

  view.append(renderNewAccountCard(units.units));

  const list = el("div", { class: "card" }, el("h2", { text: "Accounts" }));
  if (!data.accounts.length) {
    list.append(el("p", { class: "lede", text: "No accounts yet." }));
  }

  for (const account of data.accounts) {
    list.append(renderAccountRow(account, units.units));
  }
  view.append(list);
}

function renderNewAccountCard(units) {
  const card = el("div", { class: "card" }, el("h2", { text: "Add a staff account" }));
  const status = el("p", { class: "form-status" });

  const name = el("input", { type: "text", placeholder: "Ada Nwankwo" });
  const email = el("input", { type: "email", placeholder: "ada.nwankwo@unn.edu.ng" });
  const passwordInput = passwordField({ placeholder: "At least 10 characters", autocomplete: "new-password" });
  const password = passwordInput.input;

  const desk = el("select", {});
  desk.append(el("option", { value: "", text: "Choose a unit" }));
  for (const unit of units) {
    desk.append(el("option", { value: unit.id, text: unit.name }));
  }

  const admin = el("input", { type: "checkbox" });
  admin.id = "new-admin";

  const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Create account" });
  save.addEventListener("click", async () => {
    status.textContent = "";
    status.className = "form-status";
    const isAdmin = admin.checked;
    if (!isAdmin && !desk.value) {
      status.textContent = "Choose the unit this person works for.";
      status.className = "form-status is-error";
      return;
    }
    save.disabled = true;
    try {
      await api("accounts", {
        method: "POST",
        body: JSON.stringify({
          name: name.value,
          email: email.value,
          password: password.value,
          desk: isAdmin ? null : desk.value,
          admin: isAdmin
        })
      });
      toast("Account created. Give them the password separately.");
      renderAccounts();
    } catch (error) {
      status.textContent = error.message;
      status.className = "form-status is-error";
      save.disabled = false;
    }
  });

  card.append(
    el("p", { class: "lede", text: "They sign in at this address and land on their own unit's queue." }),
    el("div", { class: "grid-2" },
      el("label", {}, "Full name", name),
      el("label", {}, "Email", email)
    ),
    el("div", { class: "grid-2" },
      el("label", {}, "Unit", desk),
      el("label", { for: password.id }, "First password", passwordInput.wrapper)
    ),
    el("label", { class: "check-row" },
      admin, el("span", { text: " Administrator — sees every unit and the site content" })
    ),
    status,
    save
  );
  return card;
}

function renderAccountRow(account, units) {
  const row = el("div", { class: "account-row" });
  const unitName = account.role === "admin"
    ? "All units"
    : (units.find((unit) => unit.id === account.desk) || {}).name || account.desk || "No unit";

  const left = el("div", {},
    el("p", { class: "request-title", text: account.name || account.email }),
    el("p", { class: "request-meta" },
      el("span", { text: account.email }),
      el("span", { text: unitName }),
      el("span", { text: account.active ? "active" : "disabled" })
    )
  );

  const actions = el("div", { class: "block-actions" });

  // A prompt() dialog cannot show an eye, so the new password is typed into a
  // real field on the page — masked, with the same reveal button.
  const reset = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "New password" });
  reset.addEventListener("click", async () => {
    if (row.querySelector(".reset-form")) return;

    const field = passwordField({ placeholder: "New password", autocomplete: "new-password" });
    const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Save password" });
    const cancel = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Cancel" });
    const note = el("p", { class: "form-status" });

    const form = el("div", { class: "reset-form" },
      el("p", { class: "lede", text: `A new password for ${account.email}. Tell them directly — it is never shown again.` }),
      field.wrapper,
      note,
      el("div", { class: "block-actions" }, save, cancel)
    );

    cancel.addEventListener("click", () => form.remove());
    save.addEventListener("click", async () => {
      const value = field.input.value;
      if (value.length < 10) {
        note.textContent = "Use at least 10 characters.";
        note.className = "form-status is-error";
        return;
      }
      save.disabled = true;
      try {
        await api(`accounts/${account.id}`, { method: "PATCH", body: JSON.stringify({ password: value }) });
        toast("Password changed. Give it to them directly.");
        form.remove();
      } catch (error) {
        note.textContent = error.message;
        note.className = "form-status is-error";
        save.disabled = false;
      }
    });

    row.append(form);
    field.input.focus();
  });
  actions.append(reset);

  const toggle = el("button", {
    class: "btn btn-quiet btn-small",
    type: "button",
    text: account.active ? "Disable" : "Enable"
  });
  toggle.addEventListener("click", async () => {
    try {
      await api(`accounts/${account.id}`, { method: "PATCH", body: JSON.stringify({ active: !account.active }) });
      renderAccounts();
    } catch (error) {
      toast(error.message, "error");
    }
  });
  actions.append(toggle);

  row.append(left, actions);
  return row;
}

/* --- Units and courses ---------------------------------------------------- */

async function renderCollections(which) {
  const view = which === "units" ? $("#view-units") : $("#view-courses");
  view.innerHTML = "";
  const data = await api("collections");
  state.collections = data;

  if (which === "units") {
    for (const unit of data.units) view.append(renderUnit(unit));
  } else {
    for (const course of data.courses) view.append(renderCourse(course));
  }
}

function renderUnit(unit) {
  const card = el("div", { class: "card" });
  const name = el("input", { type: "text" });
  name.value = unit.name;
  const tagline = el("input", { type: "text" });
  tagline.value = unit.tagline;

  const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Save" });
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await api(`units/${encodeURIComponent(unit.id)}`, {
        method: "PUT",
        body: JSON.stringify({ ...unit, name: name.value, tagline: tagline.value })
      });
      setSaveState(`Saved ${name.value}.`);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      save.disabled = false;
    }
  });

  card.append(
    el("div", { class: "card-head" },
      el("div", {}, el("h2", { text: unit.name }), el("span", { class: "block-key", text: unit.id })),
      save
    ),
    el("label", {}, "Name", name),
    el("label", {}, "Tagline", tagline)
  );
  return card;
}

function renderCourse(course) {
  const card = el("div", { class: "card" });
  const name = el("input", { type: "text" });
  name.value = course.name;
  const fee = el("input", { type: "number", min: "0", step: "100" });
  fee.value = course.fee;
  const duration = el("input", { type: "text" });
  duration.value = course.duration;

  const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Save" });
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await api(`courses/${encodeURIComponent(course.id)}`, {
        method: "PUT",
        body: JSON.stringify({ ...course, name: name.value, fee: Number(fee.value), duration: duration.value })
      });
      setSaveState(`Saved ${name.value}.`);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      save.disabled = false;
    }
  });

  card.append(
    el("div", { class: "card-head" },
      el("div", {}, el("h2", { text: course.name }), el("span", { class: "block-key", text: course.id })),
      save
    ),
    el("div", { class: "grid-2" },
      el("label", {}, "Course name", name),
      el("label", {}, "Fee (₦)", fee)
    ),
    el("label", {}, "Duration", duration)
  );
  return card;
}

/* --- Boot ----------------------------------------------------------------- */

(async function boot() {
  // A reset link lands on /?reset=<token>. That has to win: the person holding
  // the link is locked out, so showing them a sign-in box would hide the thing
  // they clicked for.
  const resetToken = resetTokenFromAddress();
  if (resetToken) {
    await openReset(resetToken);
    return;
  }

  // ?view=forgot is what the anchor's href says. Honour it before anything
  // else, so the screen can open even if the session call is slow.
  let askedView = "";
  try {
    askedView = (location.search.match(/[?&]view=([a-z]+)/) || [])[1] || "";
  } catch { /* fine */ }

  try {
    const session = await api("session");

    // Remember whether booking decisions are wired up, so the booking card can
    // say why instead of offering a button that would fail.
    if (session.bridge) state.bridge = session.bridge;

    // Link out to the public site, which runs as its own application.
    const siteLink = document.getElementById("site-link");
    if (siteLink && session.site) siteLink.href = session.site;

    if (session.signedIn) {
      showApp(session.user);
      if (session.database && session.database.ok === false) {
        toast("The database is not answering. Changes cannot be saved right now.", "error");
      }
      return;
    }
    // Do not offer a password box that cannot possibly work.
    showSignin(session.database && session.database.ok === false ? session.database.reason : "");
  } catch {
    showSignin("The CMS could not reach its server.");
  }

  // The address decides the card, and it is applied LAST.
  //
  // `showSignin` hides every card but the sign-in one, which is right for a
  // session that has ended — but it also ran over `?view=forgot` and put the
  // sign-in card back on top of the screen the link asked for. Signing in and
  // landing on the right card are two separate decisions; this is the second.
  if (askedView === "forgot") {
    showForgetScreen();
  } else if (askedView === "register") {
    showCard("register");
    loadOffices();
  }
})();
