"use strict";

/**
 * ICT Innovation Center — client application.
 *
 * Sections:
 *   1. Helpers
 *   2. Page router (single-page views driven by ?page=…)
 *   3. Mobile navigation
 *   4. Unit carousel (hierarchical grid + directional flip)
 *   5. Meeting request flow
 *   6. Training registration
 *   7. Shared service-request forms
 *   8. Contact panel and page utilities
 */

/* -------------------------------------------------------------------------- */
/* 1. Helpers                                                                  */
/* -------------------------------------------------------------------------- */

const prefersReducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

const currentYear = document.querySelector("#current-year");
if (currentYear) currentYear.textContent = new Date().getFullYear();

const SERVER_UNREACHABLE =
  "The website could not reach its server. Make sure it is running (node server.js), then try again.";

/*
 * Where the API lives.
 *
 * Normally the page and the API are served by the same Node process, so a
 * relative "/api/..." URL is correct. Two common development setups break that
 * assumption:
 *
 *   - the HTML is opened straight from disk (file://), where "/api/..." points
 *     at the file system;
 *   - the HTML is served by a static-only dev server such as VS Code Live
 *     Server on :5500, where "/api/..." hits that server and answers 404 HTML.
 *
 * Both look identical in the browser — "could not reach its server" — so the
 * address is worked out once, up front, by asking the current origin for
 * /api/health. If it does not answer as our server, fall back to the Node port.
 */
let apiBasePromise = null;

/** Ask an origin whether it is running our Node server. */
/**
 * True when this document has an opaque origin — a sandboxed iframe (a hosting
 * preview pane) or a `file://` page. Such a page cannot share cookies and its
 * requests are always cross-origin, so credentials must be omitted and the
 * desk session rides the `X-Desk-Session` token instead.
 */
function isOpaqueOrigin() {
  return window.location.protocol === "file:" || window.origin === "null" || window.location.origin === "null";
}

/** This page's origin as a usable base URL, or "" when it has none. */
function pageOrigin() {
  const origin = window.location.origin;
  return !origin || origin === "null" ? "" : origin;
}

async function probeServer(origin) {
  try {
    // Always an absolute URL in explicit CORS mode. A sandboxed preview frame
    // (and a file:// page) has an opaque origin, where a bare "" base would
    // make the request "same-origin" and the browser would refuse it outright.
    const base = origin || pageOrigin() || window.location.href.replace(/[?#].*$/, "");
    const response = await fetch(`${base}/api/health`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      mode: "cors",
      credentials: "omit"
    });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null);
    return Boolean(body && body.service === "ict-innovation-center");
  } catch {
    return false;
  }
}

async function resolveApiBase() {
  if (!apiBasePromise) {
    apiBasePromise = (async () => {
      /*
       * This is a live site: every answer comes from the server and its stored
       * records. A page opened from disk has no origin, so it can never hold a
       * session — it is told so plainly rather than being given a fake copy.
       */
      if (window.location.protocol === "file:") {
        console.warn("[ICT] Opened from disk — the site needs its server.");
        return "";
      }

      // 1. Served by node server.js — the normal case.
      //    Return the absolute origin, so the URL stays same-origin for the
      //    proxy host yet is never resolved against an opaque frame origin.
      if (await probeServer("")) return pageOrigin();

      // 2. A static dev server (Live Server) — try the Node port.
      const host = window.location.hostname || "localhost";
      const fallback = `http://${host}:3000`;
      if (await probeServer(fallback)) {
        console.info(`[ICT] API not served from this origin; using ${fallback}`);
        return fallback;
      }

      // 3. No server anywhere. Requests fail with the real reason; nothing is
      //    faked in the browser.
      console.warn("[ICT] No server answered. Start it with: node server.js");
      return "";
    })();
  }
  return apiBasePromise;
}

/** Resolve a "/api/..." path against whichever origin hosts the API. */
async function apiUrl(path) {
  const base = await resolveApiBase();
  return `${base}${path}`;
}

/** fetch() against the API. There is no local fallback: this is a live site. */
async function apiFetch(path, options = {}) {
  // Settle where the API lives first, so the very first call already knows.
  await resolveApiBase();
  return fetch(await apiUrl(path), {
    // A page opened from disk, or framed without same-origin, cannot share
    // cookies; everything else may.
    credentials: isOpaqueOrigin() ? "omit" : "include",
    ...options
  });
}

async function readJsonResponse(response) {
  const text = await response.text();
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (!response.ok || response.status >= 400) throw new Error(SERVER_UNREACHABLE);
    throw new Error("The server returned an unexpected response. Please try again.");
  }
}

async function postJson(url, body) {
  // One quiet retry covers a server that is restarting between requests.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await postJsonOnce(url, body);
    } catch (error) {
      if (error.message !== SERVER_UNREACHABLE || attempt >= 1) throw error;
      await wait(1200);
    }
  }
}

async function postJsonOnce(url, body) {
  let response;
  try {
    response = await apiFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch {
    // fetch() itself rejects when nothing answers at all.
    throw new Error(SERVER_UNREACHABLE);
  }
  const result = await readJsonResponse(response);
  if (!response.ok || !result) {
    const error = new Error((result && result.error) || "We couldn’t send your request. Please try again.");
    // The server sometimes explains how to recover (e.g. "pay onsite instead"),
    // so keep its answer on the error for callers that can use it.
    error.status = response.status;
    error.payload = result || null;
    throw error;
  }
  return result;
}

function setStatus(element, message, state = "") {
  if (!element) return;
  element.textContent = message;
  element.className = `form-status${state ? ` ${state}` : ""}`;
}

function setStatusWithRetry(element, message, retry) {
  if (!element) return;
  setStatus(element, "", "error");
  element.append(message, " ");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "text-button";
  button.textContent = "Try again";
  button.addEventListener("click", retry, { once: true });
  element.appendChild(button);
}

/* -------------------------------------------------------------------------- */
/* 2. Page router                                                              */
/* -------------------------------------------------------------------------- */

const PAGE_TITLES = {
  home: null,
  about: "About us",
  innovation: "Innovation Unit",
  meeting: "Meeting request",
  "id-card": "UNN ID card",
  website: "Website Unit",
  webometrics: "Webometrics Unit",
  training: "Training",
  software: "Software Unit",
  hardware: "Hardware Unit",
  portal: "Portal Unit"
};

const pageViews = Object.fromEntries(
  Object.entries({
    home: "#home-view",
    about: "#about-view",
    innovation: "#innovation-view",
    meeting: "#meeting-view",
    "id-card": "#id-card-view",
    website: "#website-view",
    webometrics: "#webometrics-view",
    training: "#training-view",
    software: "#software-view",
    hardware: "#hardware-view",
    portal: "#portal-view"
  }).map(([name, selector]) => [name, document.querySelector(selector)])
);

function currentPage() {
  const page = new URLSearchParams(window.location.search).get("page");
  return Object.hasOwn(pageViews, page) ? page : "home";
}

function updateDocumentTitle(page) {
  const section = PAGE_TITLES[page];
  document.title = section
    ? `${section} | ICT Innovation Center`
    : "ICT Innovation Center | University of Nigeria, Nsukka";
}

function showPage(page, { push = true, focusHeading = true } = {}) {
  if (!Object.hasOwn(pageViews, page) || !pageViews[page]) return;

  Object.entries(pageViews).forEach(([name, view]) => {
    if (view) view.hidden = name !== page;
  });

  if (push) {
    const url = new URL(window.location.href);
    if (page === "home") url.searchParams.delete("page");
    else url.searchParams.set("page", page);
    window.history.pushState({ page }, "", `${url.pathname}${url.search}${url.hash}`);
  }

  updateDocumentTitle(page);
  window.scrollTo({ top: 0 });

  if (page === "portal") portalEnter();

  if (focusHeading) {
    const heading = pageViews[page].querySelector("h1");
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
    }
  }
}

function goToSection(selector) {
  showPage("home", { push: true, focusHeading: false });
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      const section = document.querySelector(selector);
      if (!section) return;
      const headerOffset = 92;
      const top = section.getBoundingClientRect().top + window.scrollY - headerOffset;
      window.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    });
  });
}

document.querySelectorAll("[data-page]").forEach((control) => {
  control.addEventListener("click", (event) => {
    event.preventDefault();
    const page = control.dataset.page;

    if (page === "home") {
      // The logo and "back to home" links return to the top of the homepage;
      // unit-level links jump straight to the services grid.
      const returnsToTop = control.matches(".brand, .back-link");
      if (returnsToTop) {
        showPage("home", { focusHeading: false });
        closeNav();
        return;
      }
      goToSection("#units");
      return;
    }

    resetMeetingFlow();
    // Looked up here rather than at module scope: this handler is bound before
    // the training section's constants are declared, and reading the element
    // lazily cannot fall into that temporal dead zone.
    const registration = document.querySelector("#training-registration");
    if (registration) registration.hidden = true;
    closeNav();
    showPage(page);
  });
});

document.querySelectorAll('a[href="#units"], a[href="#training"]').forEach((link) => {
  link.addEventListener("click", (event) => {
    const selector = link.getAttribute("href");
    if (!selector) return;
    event.preventDefault();
    closeNav();
    goToSection(selector);
  });
});

window.addEventListener("popstate", () => showPage(currentPage(), { push: false }));

/* -------------------------------------------------------------------------- */
/* 3. Mobile navigation                                                        */
/* -------------------------------------------------------------------------- */

const navToggle = document.querySelector("#nav-toggle");
const siteNav = document.querySelector("#site-nav");

function setNavOpen(open) {
  if (!navToggle || !siteNav) return;
  navToggle.setAttribute("aria-expanded", String(open));
  siteNav.classList.toggle("is-open", open);
  document.body.classList.toggle("nav-open", open);
}

function closeNav() {
  setNavOpen(false);
}

if (navToggle && siteNav) {
  navToggle.addEventListener("click", () => {
    setNavOpen(navToggle.getAttribute("aria-expanded") !== "true");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeNav();
  });
  document.addEventListener("click", (event) => {
    if (!document.body.classList.contains("nav-open")) return;
    if (siteNav.contains(event.target) || navToggle.contains(event.target)) return;
    closeNav();
  });
  window.addEventListener("resize", () => {
    if (window.innerWidth > 900) closeNav();
  });
}

/* -------------------------------------------------------------------------- */
/* 4. Unit carousel                                                            */
/* -------------------------------------------------------------------------- */

const unitGrid = document.querySelector("#unit-grid");
const unitCards = unitGrid ? [...unitGrid.querySelectorAll("[data-unit-card]")] : [];
const unitPageLabel = document.querySelector("#unit-page-label");
const unitPreviousButton = document.querySelector("#unit-page-previous");
const unitNextButton = document.querySelector("#unit-page-next");
const unitPageStatus = document.querySelector("#unit-page-status");

const UNITS_PER_PAGE = 5;
const TOTAL_PAGES = Math.max(1, Math.ceil(unitCards.length / UNITS_PER_PAGE));
const FLIP_DURATION_MS = 340;
const FLIP_STAGGER_MS = 45;

let unitPage = 0;
let unitTransitioning = false;

function unitsOnPage(page) {
  const start = page * UNITS_PER_PAGE;
  return { start, end: Math.min(start + UNITS_PER_PAGE, unitCards.length) };
}

function renderUnitPage() {
  const pageOf = (index) => Math.floor(index / UNITS_PER_PAGE);
  unitCards.forEach((card, index) => {
    card.hidden = pageOf(index) !== unitPage;
  });

  unitGrid.dataset.page = unitPage === 0 ? "first" : "second";
  const { start, end } = unitsOnPage(unitPage);

  if (unitPage === 0) {
    unitPageLabel.textContent = "View other units";
    unitPreviousButton.hidden = true;
    unitNextButton.hidden = TOTAL_PAGES === 1;
  } else {
    unitPageLabel.textContent = "View first five units";
    unitPreviousButton.hidden = false;
    unitNextButton.hidden = unitPage === TOTAL_PAGES - 1;
  }

  unitPageStatus.textContent = `Showing units ${start + 1}–${end} of ${unitCards.length}`;
}

/**
 * Stagger cards in the direction of travel: the far edge starts first so the
 * flip reads as a wave moving right-to-left (next) or left-to-right (previous).
 */
function applyFlipOrder(cards, direction) {
  const ordered = cards
    .map((card) => ({ card, rect: card.getBoundingClientRect() }))
    .sort((a, b) => {
      const rowDifference = Math.round(a.rect.top) - Math.round(b.rect.top);
      if (Math.abs(rowDifference) > 4) return rowDifference;
      return direction === "next" ? b.rect.left - a.rect.left : a.rect.left - b.rect.left;
    });

  ordered.forEach(({ card }, index) => {
    card.style.setProperty("--flip-order", String(index));
  });
}

function setUnitControlsDisabled(disabled) {
  unitPreviousButton.disabled = disabled;
  unitNextButton.disabled = disabled;
  unitGrid.setAttribute("aria-busy", String(disabled));
}

async function changeUnitPage(targetPage) {
  if (!unitGrid || unitTransitioning) return;
  if (targetPage === unitPage || targetPage < 0 || targetPage >= TOTAL_PAGES) return;

  const direction = targetPage > unitPage ? "next" : "previous";
  unitTransitioning = true;
  setUnitControlsDisabled(true);

  if (prefersReducedMotion()) {
    unitPage = targetPage;
    renderUnitPage();
    unitTransitioning = false;
    setUnitControlsDisabled(false);
    (targetPage === 0 ? unitNextButton : unitPreviousButton).focus();
    return;
  }

  const outgoing = unitCards.filter((card) => !card.hidden);
  applyFlipOrder(outgoing, direction);
  unitGrid.dataset.direction = direction;
  unitGrid.dataset.phase = "leaving";
  await wait(FLIP_DURATION_MS + (outgoing.length - 1) * FLIP_STAGGER_MS + 40);

  unitPage = targetPage;
  renderUnitPage();

  const incoming = unitCards.filter((card) => !card.hidden);
  applyFlipOrder(incoming, direction);
  unitGrid.dataset.phase = "entering";
  void unitGrid.offsetWidth; // flush the entering transform before animating in
  unitGrid.dataset.phase = "settling";
  await wait(FLIP_DURATION_MS + (incoming.length - 1) * FLIP_STAGGER_MS + 60);

  unitGrid.dataset.phase = "idle";
  unitTransitioning = false;
  setUnitControlsDisabled(false);
  (targetPage === 0 ? unitNextButton : unitPreviousButton).focus();
}

if (unitGrid && unitCards.length) {
  unitPreviousButton.addEventListener("click", () => changeUnitPage(unitPage - 1));
  unitNextButton.addEventListener("click", () => changeUnitPage(unitPage + 1));
  unitGrid.dataset.direction = "next";
  renderUnitPage();
}

/* -------------------------------------------------------------------------- */
/* 5. Meeting request flow                                                     */
/* -------------------------------------------------------------------------- */

const meetingForm = document.querySelector("#meeting-form");
const meetingTypeInput = document.querySelector("#meeting-type");
const locationField = document.querySelector(".location-field");
const locationInput = locationField ? locationField.querySelector("input") : null;
const meetingStatus = document.querySelector("#meeting-status");
const meetingTypeLabel = document.querySelector("#meeting-form-type");

const MEETING_TYPE_COPY = {
  facility: {
    label: "AT THE ICT CENTER",
    title: "Choose a day at the Center",
    hours: "Four-hour blocks · 9am – 1pm or 10am – 2pm",
    note: "One booking per block. The conference room and its Zoom link are reserved once the Unit accepts."
  },
  outside: {
    label: "ON-SITE MEETING",
    title: "Choose a day for us to come to you",
    hours: "Four-hour blocks · 9am – 1pm or 10am – 2pm",
    note: "One booking per block. The team travels to you and opens a Zoom room for the four hours."
  }
};

const booking = {
  type: "facility",
  days: [],
  today: "",
  monthIndex: 0,
  months: [],
  selectedDate: "",
  selectedTime: "",
  loading: false
};

const calendarGrid = document.querySelector("#calendar-grid");
const calendarMonth = document.querySelector("#calendar-month");
const calendarPrev = document.querySelector("#calendar-prev");
const calendarNext = document.querySelector("#calendar-next");
const bookingTitle = document.querySelector("#booking-title");
const bookingHours = document.querySelector("#booking-hours");
const bookingTimes = document.querySelector("#booking-times");
const bookingDay = document.querySelector("#booking-day");
const slotGrid = document.querySelector("#slot-grid");
const bookingNote = document.querySelector("#booking-note");
const meetingDateInput = document.querySelector("#meeting-date");
const meetingTimeInput = document.querySelector("#meeting-time");

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

function monthKey(dateString) {
  return String(dateString).slice(0, 7);
}

function monthLabel(key) {
  const [year, month] = key.split("-");
  return `${MONTH_NAMES[Number(month) - 1]} ${year}`;
}

function dayLabel(dateString) {
  return new Date(`${dateString}T12:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC"
  });
}

/** Load the availability window for the selected section. */
async function loadAvailability(type) {
  booking.loading = true;
  if (calendarGrid) calendarGrid.innerHTML = `<p class="calendar-loading">Loading available days…</p>`;

  try {
    const response = await apiFetch(`/api/meetings/availability?type=${encodeURIComponent(type)}&days=120`, {
      headers: { Accept: "application/json" }
    });
    const data = await readJsonResponse(response);
    if (!response.ok || !data || !Array.isArray(data.days)) {
      throw new Error((data && data.error) || "The calendar could not be loaded.");
    }

    booking.days = data.days;
    booking.today = data.today || data.from;
    booking.months = [...new Set(data.days.map((day) => monthKey(day.date)))];
    booking.monthIndex = 0;
    renderCalendar();
  } catch (error) {
    if (calendarGrid) {
      // Build the node instead of interpolating the message into markup: the
      // text is canned today, but this was the only place in the file that put
      // a server string through innerHTML, and one refactor would make it a hole.
      calendarGrid.textContent = "";
      const line = document.createElement("p");
      line.className = "calendar-loading is-error";
      line.textContent = (error && error.message) || "The calendar could not be loaded.";
      calendarGrid.append(line);
    }
  } finally {
    booking.loading = false;
  }
}

function renderCalendar() {
  if (!calendarGrid) return;

  const key = booking.months[booking.monthIndex];
  if (calendarMonth) calendarMonth.textContent = key ? monthLabel(key) : "—";
  if (calendarPrev) calendarPrev.disabled = booking.monthIndex <= 0;
  if (calendarNext) calendarNext.disabled = booking.monthIndex >= booking.months.length - 1;

  calendarGrid.innerHTML = "";
  const days = booking.days.filter((day) => monthKey(day.date) === key);

  if (!days.length) {
    calendarGrid.innerHTML = `<p class="calendar-loading">No bookable days in this month.</p>`;
    return;
  }

  const [year, month] = key.split("-").map(Number);
  const leading = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  for (let index = 0; index < leading; index += 1) {
    const blank = document.createElement("span");
    blank.className = "calendar-blank";
    calendarGrid.appendChild(blank);
  }

  for (const day of days) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "calendar-day";
    button.dataset.date = day.date;
    button.setAttribute("role", "gridcell");
    button.innerHTML = `<span class="calendar-day-number">${Number(day.date.slice(8, 10))}</span><span class="calendar-day-dot" aria-hidden="true"></span>`;

    const state = day.free === 0 ? "full" : day.free === day.slots.length ? "free" : "partial";
    button.classList.add(`is-${state}`);
    button.disabled = day.free === 0;
    button.setAttribute(
      "aria-label",
      `${dayLabel(day.date)} — ${day.free === 0 ? "fully booked" : `${day.free} slot${day.free === 1 ? "" : "s"} free`}`
    );
    if (day.date === booking.selectedDate) button.classList.add("is-selected");
    calendarGrid.appendChild(button);
  }
}

calendarPrev?.addEventListener("click", () => {
  booking.monthIndex = Math.max(0, booking.monthIndex - 1);
  renderCalendar();
});

calendarNext?.addEventListener("click", () => {
  booking.monthIndex = Math.min(booking.months.length - 1, booking.monthIndex + 1);
  renderCalendar();
});

calendarGrid?.addEventListener("click", (event) => {
  const button = event.target.closest(".calendar-day");
  if (!button || button.disabled) return;

  booking.selectedDate = button.dataset.date;
  booking.selectedTime = "";
  if (meetingDateInput) meetingDateInput.value = booking.selectedDate;
  if (meetingTimeInput) meetingTimeInput.value = "";

  calendarGrid.querySelectorAll(".calendar-day").forEach((cell) => {
    cell.classList.toggle("is-selected", cell === button);
  });
  renderSlots();
});

function renderSlots() {
  if (!bookingTimes || !slotGrid) return;
  const day = booking.days.find((entry) => entry.date === booking.selectedDate);
  if (!day) return;

  bookingTimes.hidden = false;
  if (bookingDay) bookingDay.textContent = dayLabel(day.date);
  slotGrid.innerHTML = "";

  for (const slot of day.slots) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `slot${slot.taken ? " is-taken" : ""}`;
    button.dataset.time = slot.time;
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", String(booking.selectedTime === slot.time));
    button.disabled = slot.taken;
    button.innerHTML = `<span>${escapeHtml(slot.label)}</span>${slot.taken ? `<small>Taken</small>` : ""}`;
    if (booking.selectedTime === slot.time) button.classList.add("is-selected");
    slotGrid.appendChild(button);
  }

  if (bookingNote) {
    bookingNote.textContent = day.free === 0 ? "That day is fully booked." : MEETING_TYPE_COPY[booking.type].note;
  }
  bookingTimes.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
}

slotGrid?.addEventListener("click", (event) => {
  const button = event.target.closest(".slot");
  if (!button || button.disabled) return;

  booking.selectedTime = button.dataset.time;
  if (meetingTimeInput) meetingTimeInput.value = booking.selectedTime;

  slotGrid.querySelectorAll(".slot").forEach((slot) => {
    const selected = slot === button;
    slot.classList.toggle("is-selected", selected);
    slot.setAttribute("aria-checked", String(selected));
  });
  setStatus(meetingStatus, `Booked for ${dayLabel(booking.selectedDate)} at ${button.querySelector("span").textContent}.`);
});

document.querySelector("[data-clear-date]")?.addEventListener("click", () => {
  booking.selectedDate = "";
  booking.selectedTime = "";
  if (meetingDateInput) meetingDateInput.value = "";
  if (meetingTimeInput) meetingTimeInput.value = "";
  if (bookingTimes) bookingTimes.hidden = true;
  calendarGrid?.querySelectorAll(".calendar-day").forEach((cell) => cell.classList.remove("is-selected"));
});

function applyMeetingType(type) {
  const copy = MEETING_TYPE_COPY[type] || MEETING_TYPE_COPY.facility;
  booking.type = type;
  if (meetingTypeLabel) meetingTypeLabel.textContent = copy.label;
  if (bookingTitle) bookingTitle.textContent = copy.title;
  if (bookingHours) bookingHours.textContent = copy.hours;
  if (bookingNote) bookingNote.textContent = copy.note;

  booking.selectedDate = "";
  booking.selectedTime = "";
  if (meetingDateInput) meetingDateInput.value = "";
  if (meetingTimeInput) meetingTimeInput.value = "";
  if (bookingTimes) bookingTimes.hidden = true;
  loadAvailability(type);
}

function resetMeetingFlow() {
  if (!meetingForm) return;
  meetingForm.hidden = true;
  meetingForm.reset();
  meetingTypeInput.value = "facility";
  locationField.hidden = true;
  locationInput.required = false;
  booking.selectedDate = "";
  booking.selectedTime = "";
  if (bookingTimes) bookingTimes.hidden = true;
  meetingForm.querySelectorAll("[aria-invalid]").forEach((field) => field.removeAttribute("aria-invalid"));
  document.querySelectorAll(".meeting-choice").forEach((choice) => choice.classList.remove("selected"));
  setStatus(meetingStatus, "Pick a date and time, then send the request.");
}

document.querySelectorAll("[data-meeting-type]").forEach((button) => {
  button.addEventListener("click", () => {
    const type = button.dataset.meetingType;
    resetMeetingFlow();
    meetingTypeInput.value = type;
    locationField.hidden = type !== "outside";
    locationInput.required = type === "outside";
    document.querySelectorAll(".meeting-choice").forEach((choice) => {
      choice.classList.toggle("selected", choice === button);
    });
    meetingForm.hidden = false;
    applyMeetingType(type);
    setStatus(meetingStatus, "Pick an available day, then a time.");
    meetingForm.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  });
});

const resetMeetingButton = document.querySelector("[data-reset-meeting]");
if (resetMeetingButton) resetMeetingButton.addEventListener("click", resetMeetingFlow);

if (meetingForm) {
  meetingForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    if (!booking.selectedDate || !booking.selectedTime) {
      setStatus(meetingStatus, "Choose a date from the calendar and a time before sending.", "error");
      document.querySelector("#booking-calendar")?.scrollIntoView({
        block: "center",
        behavior: prefersReducedMotion() ? "auto" : "smooth"
      });
      return;
    }
    if (!meetingForm.reportValidity()) return;

    const submitButton = meetingForm.querySelector('button[type="submit"]');
    const originalLabel = submitButton.innerHTML;
    const body = Object.fromEntries(new FormData(meetingForm).entries());

    submitButton.disabled = true;
    submitButton.textContent = "Sending request…";
    setStatus(meetingStatus, "Sending your request…");

    try {
      const result = await postJson("/api/meetings", body);
      meetingForm.reset();
      meetingTypeInput.value = body.meetingType;
      locationField.hidden = body.meetingType !== "outside";
      locationInput.required = body.meetingType === "outside";
      document.querySelectorAll(".meeting-choice").forEach((choice) => {
        choice.classList.toggle("selected", choice.dataset.meetingType === body.meetingType);
      });
      booking.selectedDate = "";
      booking.selectedTime = "";
      if (bookingTimes) bookingTimes.hidden = true;
      applyMeetingType(body.meetingType);

      const deskNote =
        result.channel === "email"
          ? "It is on the Innovation Unit's desk."
          : "Email delivery is not configured on this server, so it was saved to the Center's submission store for the unit to pick up.";
      setStatus(
        meetingStatus,
        `Request ${result.meeting.id} sent for ${dayLabel(result.meeting.date)}, ${result.meeting.timeLabel}. ` +
          `${deskNote} They confirm it, reserve the Zoom room and email you the join link then. Payment is made onsite.`,
        "success"
      );
    } catch (error) {
      setStatus(meetingStatus, error.message, "error");
      if (/just taken/i.test(error.message)) loadAvailability(booking.type);
    } finally {
      submitButton.disabled = false;
      submitButton.innerHTML = originalLabel;
    }
  });
}

/* -------------------------------------------------------------------------- */
/* 6. Training registration                                                    */
/* -------------------------------------------------------------------------- */

const trainingRegistration = document.querySelector("#training-registration");
const trainingForm = document.querySelector("#training-form");
const courseSelect = document.querySelector("#training-course");
const courseFee = document.querySelector("#course-fee");

const COURSE_FEES = { basic: "₦25,000", coding: "₦35,000" };

const registerTrainingButton = document.querySelector("[data-show-training-form]");
if (registerTrainingButton) {
  registerTrainingButton.addEventListener("click", () => {
    trainingRegistration.hidden = false;
    trainingRegistration.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    trainingForm.querySelector("input[name='name']").focus({ preventScroll: true });
  });
}

if (courseSelect) {
  courseSelect.addEventListener("change", () => {
    courseFee.textContent = COURSE_FEES[courseSelect.value] || "Select a course";
  });
}

/* -------------------------------------------------------------------------- */
/* 7. Shared service-request forms                                             */
/* -------------------------------------------------------------------------- */

const SUCCESS_MESSAGES = {
  contact: "Thanks — your message is on its way. The team will reply soon.",
  software: "Your website request has been sent. The Software Unit will review it and contact you about a fixed cost.",
  hardware: "Your repair request has been sent. The Hardware Unit will follow up about assessment and pricing.",
  portal: "Your portal request has been sent. The Portal Unit will investigate and get back to you.",
  training: "Your registration has been sent. The Training Unit will confirm your place and share payment details."
};

document.querySelectorAll("[data-service-form]").forEach((form) => {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;

    const serviceType = form.dataset.serviceForm;
    const status = form.querySelector(".form-status");
    const submitButton = form.querySelector('button[type="submit"]');
    const originalLabel = submitButton.innerHTML;
    const body = Object.fromEntries(new FormData(form).entries());
    body.serviceType = serviceType;

    submitButton.disabled = true;
    submitButton.textContent = "Sending request…";
    setStatus(status, "Sending your request securely…");

    try {
      const result = await postJson("/api/service-requests", body);
      form.reset();
      if (serviceType === "training" && courseFee) courseFee.textContent = "Select a course";
      const base = SUCCESS_MESSAGES[serviceType] || "Your request has been sent.";
      // Say plainly where the request actually went. With no email key the
      // server stores it instead of sending it, and the visitor is told so.
      const note =
        result && result.channel === "file"
          ? " It is saved in the Center's submission store — email delivery is not configured yet, so the unit will pick it up from there."
          : result && result.channel === "email"
            ? " It has been emailed to the unit."
            : "";
      setStatus(status, base + note, "success");
    } catch (error) {
      setStatus(status, error.message, "error");
    } finally {
      submitButton.disabled = false;
      submitButton.innerHTML = originalLabel;
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 7b. Website (student email) and Webometrics forms                           */
/* -------------------------------------------------------------------------- */

const UNIT_FORM_META = {
  website: {
    endpoint: "/api/unit-requests/website",
    form: "#student-email-form",
    status: "#student-email-status",
    idle: "",
    done: (id) => `Sent as ${id}. The Website Unit has it on its dashboard and will reply to your personal email.`
  },
  webometrics: {
    endpoint: "/api/unit-requests/webometrics",
    form: "#webometrics-form",
    status: "#webometrics-status",
    idle: "",
    done: (id) => `Sent as ${id}. The Webometrics Unit has it on its dashboard and will reply to your staff email.`
  }
};

for (const [kind, meta] of Object.entries(UNIT_FORM_META)) {
  const form = document.querySelector(meta.form);
  if (!form) continue;

  const status = document.querySelector(meta.status);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;

    const submitButton = form.querySelector('button[type="submit"]');
    const originalLabel = submitButton.innerHTML;
    const body = Object.fromEntries(new FormData(form).entries());

    submitButton.disabled = true;
    submitButton.textContent = "Sending…";
    setStatus(status, "Sending your request…");

    try {
      const result = await postJson(meta.endpoint, body);
      form.reset();
      setStatus(status, meta.done(result.request.id), "success");
      form.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    } catch (error) {
      setStatus(status, error.message, "error");
    } finally {
      submitButton.disabled = false;
      submitButton.innerHTML = originalLabel;
    }
  });

  // A recovery request needs the profile link, so ask for it in the browser too.
  if (kind === "webometrics") {
    const topic = form.querySelector("select[name='topic']");
    const link = form.querySelector("input[name='scholarUrl']");
    if (topic && link) {
      const sync = () => {
        const needsLink = ["scholar-recover", "scholar-update", "publication"].includes(topic.value);
        link.required = needsLink;
        const hint = link.parentElement.querySelector(".field-hint");
        if (hint) {
          hint.textContent = needsLink
            ? "Paste the link so the team can find your profile — required for this request."
            : "Optional. Paste your profile link if you have one.";
        }
      };
      topic.addEventListener("change", sync);
      sync();
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 8. Contact panel and page utilities                                         */
/* -------------------------------------------------------------------------- */

const contactTrigger = document.querySelector("[data-show-contact]");
if (contactTrigger) {
  contactTrigger.addEventListener("click", () => {
    const form = document.querySelector("#contact-form");
    const isOpening = form.hidden;
    form.hidden = !isOpening;
    contactTrigger.setAttribute("aria-expanded", String(isOpening));
    if (isOpening) {
      form.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
      form.querySelector("input[name='name']").focus({ preventScroll: true });
    }
  });
}

document.querySelectorAll("[data-back-to-top]").forEach((button) => {
  button.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  });
});

/* -------------------------------------------------------------------------- */
/* 9. Portal service desk (student)                                           */
/* -------------------------------------------------------------------------- */

const portal = {
  step: 1,
  student: null,
  issues: [],
  issue: null,
  method: null,
  payment: null,
  receipt: null,
  ticket: null
};

const portalSteps = document.querySelector("#portal-steps");
const portalStepIndicators = [...document.querySelectorAll("[data-step-indicator]")];
const portalViews = {
  1: document.querySelector("#portal-step-identify"),
  2: document.querySelector("#portal-step-issue"),
  3: document.querySelector("#portal-step-payment"),
  4: document.querySelector("#portal-step-describe"),
  done: document.querySelector("#portal-step-done")
};

const naira = (amount) => `₦${Number(amount || 0).toLocaleString("en-NG")}`;

function initials(name) {
  return String(name || "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("");
}

function portalGoTo(step, { scroll = true } = {}) {
  portal.step = step;
  Object.entries(portalViews).forEach(([key, view]) => {
    if (view) view.hidden = String(key) !== String(step);
  });

  const numeric = Number(step);
  const feeKnown = Boolean(portal.issue);
  const hasPayment = Boolean(portal.issue && portal.issue.requiresPayment);
  portalStepIndicators.forEach((indicator) => {
    const index = Number(indicator.dataset.stepIndicator);
    const complete = step === "done" ? true : index < numeric;
    indicator.classList.toggle("is-complete", complete);
    indicator.classList.toggle("is-current", index === numeric);
    if (index === numeric) indicator.setAttribute("aria-current", "step");
    else indicator.removeAttribute("aria-current");
    // Step 3 only exists once a fee-paying issue has been chosen.
    indicator.hidden = index === 3 && feeKnown && !hasPayment && step !== "done";
  });

  const target = portalViews[step];
  if (!target || !scroll) return;
  const heading = target.querySelector("h2");
  if (heading) {
    heading.setAttribute("tabindex", "-1");
    heading.focus({ preventScroll: true });
  }
  target.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
}

function portalReset() {
  portal.student = null;
  portal.issue = null;
  portal.method = null;
  portal.payment = null;
  portal.receipt = null;
  portal.ticket = null;

  const identifyForm = document.querySelector("#portal-identify-form");
  if (identifyForm) {
    identifyForm.reset();
    setStatus(identifyForm.querySelector(".form-status"), "");
  }
  document.querySelector("#portal-issue-picker").hidden = true;
  document.querySelector("#portal-identity").hidden = false;
  document.querySelector("#issue-list").innerHTML = "";
  document.querySelector("#issue-selected").hidden = true;
  document.querySelector("#portal-issue-continue").disabled = true;
  document.querySelectorAll(".pay-method").forEach((button) => button.classList.remove("selected"));
  document.querySelector("#transfer-panel").hidden = true;
  document.querySelector("#payment-done").hidden = true;
  document.querySelector("#portal-payment-continue").disabled = true;
  document.querySelector("#invoice").hidden = true;
  setStatus(document.querySelector("#payment-status"), "");

  const receiptInput = document.querySelector("#receipt-input");
  if (receiptInput) receiptInput.value = "";
  const preview = document.querySelector("#upload-preview");
  if (preview) {
    preview.hidden = true;
    preview.innerHTML = "";
  }

  portalGoTo(1);
}

/* --- Step 1: identify ----------------------------------------------------- */

const identifyForm = document.querySelector("#portal-identify-form");
if (identifyForm) {
  identifyForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!identifyForm.reportValidity()) return;

    const status = identifyForm.querySelector(".form-status");
    const button = identifyForm.querySelector('button[type="submit"]');
    const body = Object.fromEntries(new FormData(identifyForm).entries());
    const originalLabel = button.innerHTML;

    button.disabled = true;
    button.textContent = "Checking your record…";
    setStatus(status, "");

    try {
      const result = await postJson("/api/portal/lookup", body);
      portal.student = result.student;
      portal.issues = Array.isArray(result.issues) ? result.issues : [];
      renderIdentity();
      renderIssues();
      setStatus(status, "");
      portalGoTo(2);
    } catch (error) {
      if (error.message === SERVER_UNREACHABLE) {
        setStatusWithRetry(status, error.message, () => identifyForm.requestSubmit());
      } else {
        setStatus(status, error.message, "error");
        if (/does not correspond/i.test(error.message)) {
          identifyForm.querySelector('input[name="name"]').focus();
        }
      }
    } finally {
      button.disabled = false;
      button.innerHTML = originalLabel;
    }
  });
}

/* --- Sample student records ---------------------------------------------- */
/*
 * While the server runs on its built-in SAMPLE roster (not the university
 * register) it publishes that list at /api/portal/students. Showing it lets an
 * officer see exactly what a lookup reads from. When the real export is
 * connected the endpoint answers 403 and this panel removes itself.
 */

const portalRoster = { students: [], loaded: false, failed: false };

const rosterPanel = document.querySelector("#portal-roster");
const rosterList = document.querySelector("#portal-roster-list");
const rosterFilter = document.querySelector("#portal-roster-filter");
const rosterCount = document.querySelector("#portal-roster-count");

function renderRosterList(query = "") {
  if (!rosterList) return;
  const needle = query.trim().toLowerCase();
  const matches = portalRoster.students.filter((student) =>
    needle
      ? [student.fullName, student.registrationNumber, student.department, student.faculty, student.level]
          .join(" ")
          .toLowerCase()
          .includes(needle)
      : true
  );

  rosterList.replaceChildren();

  if (!matches.length) {
    const empty = document.createElement("li");
    empty.className = "roster-empty";
    empty.textContent = "No student matches that filter.";
    rosterList.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const student of matches) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "roster-row";
    button.dataset.registration = student.registrationNumber;
    button.dataset.name = student.fullName;

    const reg = document.createElement("span");
    reg.className = "roster-reg";
    reg.textContent = student.registrationNumber;

    const name = document.createElement("span");
    name.className = "roster-name";
    name.textContent = student.fullName;

    const meta = document.createElement("span");
    meta.className = "roster-meta";
    meta.textContent = [student.department, student.level].filter(Boolean).join(" · ");

    button.append(reg, name, meta);
    item.appendChild(button);
    fragment.appendChild(item);
  }
  rosterList.appendChild(fragment);
}

async function loadSampleRoster() {
  if (!rosterPanel || portalRoster.loaded || portalRoster.failed) return;

  try {
    const response = await apiFetch("/api/portal/students", { headers: { Accept: "application/json" } });
    if (!response.ok) {
      portalRoster.failed = true;
      rosterPanel.hidden = true;
      return;
    }
    const data = await readJsonResponse(response);
    if (!data || !Array.isArray(data.students) || !data.sample) {
      portalRoster.failed = true;
      return;
    }

    portalRoster.students = data.students;
    portalRoster.loaded = true;
    rosterCount.textContent = `${data.total} student${data.total === 1 ? "" : "s"} on file`;
    renderRosterList(rosterFilter ? rosterFilter.value : "");
    rosterPanel.hidden = false;

    const hint = document.querySelector("#portal-sample-hint");
    if (hint) {
      hint.textContent = "";
      hint.append("Sample records (not the university register): ");
      const count = document.createElement("code");
      count.textContent = String(data.total);
      hint.append(count, " invented records · open the list below, or type ");
      const sample = document.createElement("code");
      sample.textContent = "2021/240001";
      hint.append(sample, ".");
    }
  } catch {
    portalRoster.failed = true;
    rosterPanel.hidden = true;
  }
}

rosterFilter?.addEventListener("input", () => renderRosterList(rosterFilter.value));

rosterList?.addEventListener("click", (event) => {
  const row = event.target.closest(".roster-row");
  if (!row || !identifyForm) return;

  identifyForm.querySelector('input[name="registrationNumber"]').value = row.dataset.registration || "";
  identifyForm.querySelector('input[name="name"]').value = row.dataset.name || "";
  setStatus(identifyForm.querySelector(".form-status"), "");
  identifyForm.requestSubmit();
});

function renderIdentity() {
  const student = portal.student;
  if (!student) return;
  document.querySelector("#portal-avatar").textContent = initials(student.fullName);
  document.querySelector("#portal-student-name").textContent = student.fullName;
  document.querySelector("#portal-student-reg").textContent = student.registrationNumber;
  document.querySelector("#portal-student-department").textContent = student.department || "—";
  document.querySelector("#portal-student-faculty").textContent = student.faculty || "—";
  document.querySelector("#portal-student-level").textContent = student.level || "—";
  document.querySelector("#portal-student-gender").textContent = student.gender || "—";
  document.querySelector("#portal-student-phone").textContent = student.phone || "—";
  document.querySelector("#portal-student-email").textContent = student.email || "—";
  document.querySelector("#portal-identity").hidden = false;
  document.querySelector("#portal-issue-picker").hidden = true;
}

/* --- Step 2: confirm and choose an issue ---------------------------------- */

const confirmIdentityButton = document.querySelector("#portal-confirm-identity");
if (confirmIdentityButton) {
  confirmIdentityButton.addEventListener("click", () => {
    document.querySelector("#portal-identity").hidden = true;
    document.querySelector("#portal-issue-picker").hidden = false;
    document.querySelector("#issue-list").querySelector("input")?.focus();
  });
}

const restartButton = document.querySelector("#portal-restart");
if (restartButton) restartButton.addEventListener("click", portalReset);

const issueBackButton = document.querySelector("#portal-issue-back");
if (issueBackButton) {
  issueBackButton.addEventListener("click", () => {
    document.querySelector("#portal-issue-picker").hidden = true;
    document.querySelector("#portal-identity").hidden = false;
    document.querySelector("#portal-issue-continue").disabled = true;
    portal.issue = null;
  });
}

function renderIssues() {
  const list = document.querySelector("#issue-list");
  list.innerHTML = "";

  for (const issue of portal.issues) {
    const id = `issue-${issue.id}`;
    const option = document.createElement("label");
    option.className = "issue-option";
    option.setAttribute("for", id);
    option.innerHTML = `
      <input type="radio" id="${id}" name="portal-issue" value="${issue.id}">
      <span class="issue-body">
        <span class="issue-title">${escapeHtml(issue.label)}</span>
        <span class="issue-summary">${escapeHtml(issue.summary)}</span>
        <span class="issue-meta">
          <span class="badge ${issue.requiresPayment ? "badge-fee" : "badge-free"}">${escapeHtml(issue.feeLabel)}</span>
        </span>
      </span>
      <span class="issue-check" aria-hidden="true"></span>
    `;
    list.appendChild(option);
  }

}

// One listener for the whole list; the options are re-rendered inside it.
document.querySelector("#issue-list")?.addEventListener("change", (event) => {
  const chosen = event.target.closest('input[name="portal-issue"]');
  if (!chosen) return;

  portal.issue = portal.issues.find((issue) => issue.id === chosen.value) || null;
  document.querySelectorAll(".issue-option").forEach((option) => {
    option.classList.toggle("is-selected", option.contains(chosen));
  });

  const summary = document.querySelector("#issue-selected");
  if (portal.issue) {
    summary.hidden = false;
    summary.innerHTML = `
      <span>Selected: <strong>${escapeHtml(portal.issue.label)}</strong></span>
      <span>${portal.issue.requiresPayment ? `Service fee <strong>${escapeHtml(portal.issue.feeLabel)}</strong>` : "<strong>No payment needed</strong>"}</span>
    `;
  } else {
    summary.hidden = true;
  }
  document.querySelector("#portal-issue-continue").disabled = !portal.issue;
});

const issueContinueButton = document.querySelector("#portal-issue-continue");
if (issueContinueButton) {
  issueContinueButton.addEventListener("click", () => {
    if (!portal.issue) return;
    if (portal.issue.requiresPayment) {
      renderPaymentSummary();
      portalPaymentReady().then(syncCardOption).catch(() => syncCardOption({ live: false, demo: false }));
      portalGoTo(3);
    } else {
      renderDescribeSummary();
      portalGoTo(4);
    }
  });
}

/* --- Step 3: payment ------------------------------------------------------ */

function renderPaymentSummary() {
  const issue = portal.issue;
  const student = portal.student;
  const container = document.querySelector("#payment-summary");
  container.innerHTML = `
    <div><span>Student</span><strong>${escapeHtml(student.fullName)}</strong></div>
    <div><span>Registration number</span><strong>${escapeHtml(student.registrationNumber)}</strong></div>
    <div><span>Issue</span><strong>${escapeHtml(issue.label)}</strong></div>
    <div class="payment-amount"><span>Amount due</span><strong>${escapeHtml(issue.feeLabel)}</strong></div>
  `;
  document.querySelector("#payment-done").hidden = true;
  document.querySelector("#portal-payment-continue").disabled = true;
}

/**
 * Only the chosen payment method may be on screen. Switching in either
 * direction must fully close the other one, including any receipt that was
 * already attached to a transfer attempt.
 */
function resetPaymentPanels() {
  const transferPanel = document.querySelector("#transfer-panel");
  if (transferPanel) transferPanel.hidden = true;

  const donePanel = document.querySelector("#payment-done");
  if (donePanel) donePanel.hidden = true;

  const continueButton = document.querySelector("#portal-payment-continue");
  if (continueButton) continueButton.disabled = true;

  const accountGrid = document.querySelector("#account-grid");
  if (accountGrid) accountGrid.innerHTML = "";

  const receiptInput = document.querySelector("#receipt-input");
  if (receiptInput) receiptInput.value = "";

  const receiptName = document.querySelector("#receipt-name");
  if (receiptName) receiptName.textContent = "";

  const cardForm = document.querySelector("#card-panel, .card-panel");
  if (cardForm) cardForm.hidden = true;
}

document.querySelectorAll("[data-pay-method]").forEach((button) => {
  button.addEventListener("click", async () => {
    const method = button.dataset.payMethod;
    const status = document.querySelector("#payment-status");

    // Close the other method before opening this one.
    resetPaymentPanels();
    portal.method = method;
    portal.payment = null;
    portal.receipt = null;

    document.querySelectorAll(".pay-method").forEach((option) => {
      option.classList.toggle("selected", option === button);
      option.setAttribute("aria-checked", String(option === button));
    });

    if (method === "transfer") {
      // The account is issued by the server alongside the payment reference.
      setStatus(status, "Preparing the account details…");
      try {
        const result = await postJson("/api/portal/payments", {
          registrationNumber: portal.student.registrationNumber,
          name: portal.student.fullName,
          issueId: portal.issue.id,
          method: "transfer"
        });
        portal.payment = result.payment;
        renderTransferAccount(result.account, result.transferNote);
        setStatus(status, "Transfer the exact amount, then upload your receipt.");
      } catch (error) {
        setStatus(status, error.message, "error");
      }
      return;
    }

    setStatus(status, "Opening secure checkout…");
    try {
      const result = await postJson("/api/portal/payments", {
        registrationNumber: portal.student.registrationNumber,
        name: portal.student.fullName,
        issueId: portal.issue.id,
        method: "card"
      });
      // Hand off to the provider's hosted checkout. The card details are only
      // ever entered on OPay's own page, never in this form.
      window.location.href = result.payment.checkoutUrl;
    } catch (error) {
      if (error.payload && error.payload.onsite) {
        // No card gateway is configured, so point at the counter. The
        // transfer panel is only opened by the transfer option, which fetches
        // the account details properly, so it is not faked from here.
        resetPaymentPanels();
        setStatus(
          status,
          `${error.message} Pay at the ICT Center instead — choose “Bank transfer” for the account details and upload your receipt.`,
          "error"
        );
        return;
      }
      setStatus(status, error.message, "error");
    }
  });
});

function escapeHtml(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The card option's one-line description must match reality: if this copy has
 * no OPay keys, the tile says so instead of promising a checkout. The answer
 * comes from /api/health and is kept, so every later visit agrees.
 */
let portalCardState = null;   // { live, demo } once the server has answered
async function portalPaymentReady() {
  if (portalCardState !== null) return portalCardState;
  try {
    const response = await apiFetch("/api/health");
    const data = await response.json();
    portalCardState = {
      live: Boolean(data && data.cardPayments),
      demo: Boolean(data && data.demoPayments)
    };
  } catch {
    portalCardState = { live: false, demo: false };
  }
  return portalCardState;
}

function syncCardOption(state) {
  const note = document.querySelector("[data-card-note]");
  const button = document.querySelector('[data-pay-method="card"]');
  const live = Boolean(state && state.live);
  const demo = Boolean(state && state.demo);

  if (note) {
    note.textContent = live
      ? "Secure checkout — we never see your card details"
      : demo
        ? "Demonstration checkout — no money moves, nothing is charged"
        : "Not switched on here — pay at the ICT Center instead";
  }
  if (button) {
    button.classList.toggle("is-unavailable", !live && !demo);
    button.classList.toggle("is-demo", !live && demo);
  }
  renderPaymentDemoBanner(!live && demo);
}

/**
 * A standing notice on the payment step while the demonstration checkout is
 * in use, so nobody watching the screen can think a card was really charged.
 */
function renderPaymentDemoBanner(show) {
  const step = document.querySelector("#portal-step-payment");
  if (!step) return;
  let banner = step.querySelector("[data-payment-demo]");

  if (!show) {
    if (banner) banner.remove();
    return;
  }
  if (banner) return;

  banner = document.createElement("p");
  banner.className = "payment-demo-banner";
  banner.setAttribute("data-payment-demo", "");
  banner.innerHTML =
    '<strong>Demo mode</strong> This copy has no OPay keys, so the card option opens a demonstration checkout: ' +
    "no money moves, no card details are collected and nothing is charged. The fee is still recorded on the ticket so the flow can be shown end to end.";
  const summary = step.querySelector("#payment-summary");
  if (summary && summary.nextSibling) step.insertBefore(banner, summary.nextSibling);
  else step.insertBefore(banner, step.firstChild.nextSibling);
}

// Ask once, at boot: the label must be settled before a student reaches step 3.
portalPaymentReady().then(syncCardOption).catch(() => syncCardOption({ live: false, demo: false }));

/**
 * Turn a server delivery record into a sentence that only claims what
 * actually happened. `emailed` is { address, channel } where channel is
 * "email" (Resend accepted it) or "file" (saved locally because no email key
 * is configured).
 */
function deliverySentence(emailed, { address = "the client", verb = "emailed" } = {}) {
  if (!emailed) return `${address} was not notified.`;
  if (emailed.channel === "email") return `${address} has been ${verb}.`;
  if (emailed.channel === "file") {
    return `Email is not configured on this server, so the notice for ${address} was saved to data/submissions/ instead of sent.`;
  }
  return `The notice for ${address} could not be sent — ${emailed.error || "the email service did not answer"}.`;
}

function renderTransferAccount(account, note) {
  const grid = document.querySelector("#account-grid");
  grid.innerHTML = `
    <div><dt>Bank</dt><dd>${escapeHtml(account.bank)}</dd></div>
    <div><dt>Account name</dt><dd>${escapeHtml(account.accountName)}</dd></div>
    <div><dt>Account number</dt><dd class="account-number">${escapeHtml(account.accountNumber)}</dd></div>
    <div><dt>Amount</dt><dd class="account-number">${escapeHtml(portal.issue.feeLabel)}</dd></div>
    <div class="full-field"><dt>Payment reference</dt><dd>${escapeHtml(portal.payment.reference)}</dd></div>
  `;
  const noteElement = document.querySelector("#transfer-note");
  if (noteElement && note) noteElement.textContent = note;
  document.querySelector("#transfer-panel").hidden = false;
  document.querySelector("#transfer-panel").scrollIntoView({
    block: "nearest",
    behavior: prefersReducedMotion() ? "auto" : "smooth"
  });
}

const receiptInput = document.querySelector("#receipt-input");
if (receiptInput) {
  receiptInput.addEventListener("change", async () => {
    const file = receiptInput.files && receiptInput.files[0];
    const hint = document.querySelector("#upload-hint");
    const preview = document.querySelector("#upload-preview");
    const status = document.querySelector("#payment-status");
    portal.receipt = null;
    document.querySelector("#portal-payment-continue").disabled = true;

    if (!file) return;

    const allowed = ["image/png", "image/jpeg", "image/webp", "application/pdf"];
    if (!allowed.includes(file.type)) {
      hint.textContent = "That file type isn’t supported. Use JPG, PNG, WebP or PDF.";
      hint.classList.add("is-error");
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      hint.textContent = "That file is larger than 4 MB. Please compress it and try again.";
      hint.classList.add("is-error");
      return;
    }

    try {
      const dataUrl = await readFileAsDataUrl(file);
      portal.receipt = { name: file.name, dataUrl, type: file.type };
      hint.classList.remove("is-error");
      hint.textContent = `${file.name} · ${file.size >= 1024 ? `${Math.round(file.size / 1024)} KB` : `${file.size} bytes`}`;
      preview.hidden = false;
      preview.innerHTML =
        file.type === "application/pdf"
          ? `<span class="preview-file">📄 ${file.name}</span>`
          : `<img src="${dataUrl}" alt="Preview of the uploaded receipt">`;
      document.querySelector("#portal-payment-continue").disabled = false;
      setStatus(status, "Receipt attached. Continue when you’re ready.");
    } catch {
      hint.textContent = "That file could not be read. Try another copy.";
      hint.classList.add("is-error");
    }
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("read-failed"));
    reader.readAsDataURL(file);
  });
}

const paymentContinueButton = document.querySelector("#portal-payment-continue");
if (paymentContinueButton) {
  paymentContinueButton.addEventListener("click", () => {
    if (portal.method === "transfer" && !portal.receipt) {
      setStatus(document.querySelector("#payment-status"), "Upload your transfer receipt to continue.", "error");
      return;
    }
    renderDescribeSummary();
    portalGoTo(4);
  });
}

/* --- Returning from a hosted checkout ------------------------------------- */

async function resumeAfterPayment(reference) {
  const status = document.querySelector("#payment-status");
  try {
    const result = await apiFetch(`/api/portal/payments/${encodeURIComponent(reference)}`, {
      headers: { Accept: "application/json" }
    }).then(readJsonResponse);

    if (!result || !result.payment) throw new Error("That payment reference was not found.");
    const payment = result.payment;

    if (payment.status !== "paid") {
      // Not settled yet — send the student back to the start of the flow.
      return false;
    }

    const issueList = await apiFetch("/api/portal/issues").then(readJsonResponse);
    portal.issues = issueList.issues || [];
    portal.issue = portal.issues.find((issue) => issue.id === payment.issueId) || null;
    portal.student = {
      fullName: payment.student.fullName,
      registrationNumber: payment.registrationNumber,
      department: payment.student.department,
      email: payment.student.email,
      phone: payment.student.phone,
      gender: "",
      level: ""
    };
    portal.payment = payment;
    portal.method = payment.method;

    renderIdentity();
    renderIssues();
    document.querySelector("#portal-identity").hidden = true;
    document.querySelector("#portal-issue-picker").hidden = false;
    document.querySelectorAll(".issue-option").forEach((option) => {
      const input = option.querySelector("input");
      const selected = input && input.value === payment.issueId;
      option.classList.toggle("is-selected", Boolean(selected));
      if (selected) input.checked = true;
    });

    renderDescribeSummary();
    portalGoTo(4);
    setStatus(status, `Payment received — ${payment.amountLabel} (${payment.rrr || reference}).`);
    return true;
  } catch (error) {
    setStatus(status, error.message || "We couldn’t check that payment.", "error");
    return false;
  }
}

/* --- Step 4: describe and submit ------------------------------------------ */

function renderDescribeSummary() {
  const container = document.querySelector("#describe-summary");
  const paymentLine = portal.payment
    ? `<div><span>Payment</span><strong>${portal.method === "transfer" ? "Transfer receipt attached" : "Paid"} · ${naira(portal.payment.amount)}</strong></div>`
    : `<div><span>Payment</span><strong>Not required</strong></div>`;

  container.innerHTML = `
    <div><span>Student</span><strong>${escapeHtml(portal.student.fullName)} · ${escapeHtml(portal.student.registrationNumber)}</strong></div>
    <div><span>Issue</span><strong>${escapeHtml(portal.issue.label)}</strong></div>
    ${paymentLine}
  `;

  // The Portal Unit reads every request and decides what happens next, so the
  // student is told the process rather than promised a visit (or no visit).
  const note = document.querySelector("#attendance-note");
  if (note) {
    note.hidden = false;
    note.innerHTML = `<span aria-hidden="true">ⓘ</span><span>The Portal Unit reads your request and emails you at <strong>${
      portal.student.email
    }</strong> with the outcome — either that it is fixed, or when to come to the ICT Center. Most requests are answered within one working day.</span>`;
  }
}

const describeForm = document.querySelector("#portal-describe-form");
if (describeForm) {
  describeForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!describeForm.reportValidity()) return;

    const status = describeForm.querySelector(".form-status");
    const button = describeForm.querySelector('button[type="submit"]');
    const originalLabel = button.innerHTML;
    const description = describeForm.querySelector('textarea[name="description"]').value.trim();

    button.disabled = true;
    button.textContent = "Sending to the Portal Unit…";
    setStatus(status, "");

    try {
      const result = await postJson("/api/portal/tickets", {
        registrationNumber: portal.student.registrationNumber,
        name: portal.student.fullName,
        issueId: portal.issue.id,
        description,
        paymentReference: portal.payment ? portal.payment.reference : undefined,
        receiptDataUrl: portal.receipt ? portal.receipt.dataUrl : undefined
      });

      portal.ticket = result.ticket;
      renderDone(result.ticket);
      portalGoTo("done");
    } catch (error) {
      setStatus(status, error.message, "error");
    } finally {
      button.disabled = false;
      button.innerHTML = originalLabel;
    }
  });
}

function renderDone(ticket) {
  document.querySelector("#done-email").textContent = ticket.studentEmail;
  document.querySelector("#done-grid").innerHTML = `
    <div><dt>Ticket number</dt><dd class="emphasis">${escapeHtml(ticket.id)}</dd></div>
    <div><dt>Issue</dt><dd>${escapeHtml(ticket.issueLabel)}</dd></div>
    <div><dt>Fee</dt><dd>${escapeHtml(ticket.feeLabel)}</dd></div>
    <div><dt>Payment</dt><dd>${
      ticket.paymentStatus === "paid"
        ? "Paid"
        : ticket.paymentStatus === "receipt-submitted"
          ? "Transfer receipt received — awaiting verification"
          : "Not required"
    }</dd></div>
    <div><dt>Submitted</dt><dd>${new Date(ticket.createdAt).toLocaleString("en-NG")}</dd></div>
  `;

  const invoice = document.querySelector("#invoice");
  if (ticket.payment && ticket.paymentStatus === "paid") {
    invoice.hidden = false;
    invoice.innerHTML = `
      <div class="invoice-head">
        <span>PAYMENT CONFIRMATION</span>
        <span class="invoice-ok">PAID</span>
      </div>
      <dl class="invoice-grid">
        <div><dt>Payment reference (RRR)</dt><dd>${escapeHtml(ticket.payment.rrr || "—")}</dd></div>
        <div><dt>Amount</dt><dd>${naira(ticket.payment.amount)}</dd></div>
        <div><dt>Method</dt><dd>${ticket.payment.method === "card" ? "Card" : "Bank transfer"}</dd></div>
        <div><dt>Reference</dt><dd>${escapeHtml(ticket.payment.reference)}</dd></div>
      </dl>
      <button class="text-button" type="button" data-print-invoice>Print this confirmation</button>
    `;
  } else {
    invoice.hidden = true;
  }

  // No promise about whether a visit is needed — that is the desk's call, and it
  // arrives by email with the ticket number quoted.
  const attendance = document.querySelector("#done-attendance");
  attendance.hidden = false;
  attendance.innerHTML = `<span aria-hidden="true">ⓘ</span><span><strong>What happens next:</strong> the Portal Unit reviews this request and emails <strong>${
    escapeHtml(ticket.studentEmail)
  }</strong>. The email will either confirm the fix or tell you when to come to the ICT Center with your ID card, quoting <strong>${
    escapeHtml(ticket.id)
  }</strong>.</span>`;
}

document.querySelector("#invoice")?.addEventListener("click", (event) => {
  if (event.target.closest("[data-print-invoice]")) window.print();
});

const startOverButton = document.querySelector("#portal-start-over");
if (startOverButton) startOverButton.addEventListener("click", portalReset);

/* Called every time the portal page opens. */
let portalResumeAttempted = false;

function portalEnter() {
  const reference = new URLSearchParams(window.location.search).get("payment");

  if (reference && !portalResumeAttempted) {
    portalResumeAttempted = true;
    resumeAfterPayment(reference).then((resumed) => {
      if (!resumed) portalGoTo(1, { scroll: false });
    });
    return;
  }

  if (!portal.student) portalGoTo(1, { scroll: false });
  loadSampleRoster();
}

/* -------------------------------------------------------------------------- */
/* Boot */
showPage(currentPage(), { push: false, focusHeading: false });
