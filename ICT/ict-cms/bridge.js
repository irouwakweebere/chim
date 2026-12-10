/**
 * The bridge to the public website.
 *
 * The CMS and the website are separate applications that share a database and
 * nothing else. Most of the time that is enough: content is edited here and
 * read there, requests are written there and read here.
 *
 * Accepting a booking is the exception. It has to create a Zoom meeting on the
 * Center's Zoom account and email the client, and both of those live in the
 * website's configuration — its Zoom credentials, its mail transport, its
 * `config.innovationEmail`. Reimplementing them here would mean two copies of
 * the Zoom client and two mail setups, and the moment they disagreed the
 * client would get a link the officer never saw.
 *
 * So the website stays the only thing that talks to Zoom, and this module is
 * how the CMS asks it to. The two agree on one shared secret,
 * INTERNAL_BRIDGE_TOKEN, set in both .env files.
 *
 * When the token or the URL is missing the bridge is "closed": the CMS still
 * shows the booking, but it says decisions are switched off instead of
 * offering a button that would fail.
 */

const config = require("./bridge-config");

const TIMEOUT_MS = 20_000;

function bridgeConfigured() {
  return Boolean(config.url && config.token);
}

/**
 * Why the bridge is closed, in words an officer can act on. Empty when it is
 * open.
 */
function bridgeProblem() {
  if (bridgeConfigured()) return "";
  const missing = [];
  if (!config.url) missing.push("WEBSITE_URL");
  if (!config.token) missing.push("INTERNAL_BRIDGE_TOKEN");
  return `Booking decisions are switched off: ${missing.join(" and ")} ${
    missing.length > 1 ? "are" : "is"
  } not set in ict-cms/.env. They must match the website's .env.`;
}

class BridgeError extends Error {
  constructor(message, { status = 0, code = "", detail = "" } = {}) {
    super(message);
    this.name = "BridgeError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Call the website. Returns the parsed body on success.
 *
 * Every failure is turned into a sentence that names the actual problem —
 * "the website is not answering" is actionable; "fetch failed" is not.
 */
async function call(path, { method = "GET", body } = {}) {
  if (!bridgeConfigured()) throw new BridgeError(bridgeProblem(), { code: "BRIDGE_CLOSED" });

  const url = `${config.url}${path}`;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (error) {
    const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new BridgeError(
      timedOut
        ? `The website at ${config.url} did not answer within ${TIMEOUT_MS / 1000} seconds.`
        : `The website at ${config.url} could not be reached. Is it running?`,
      { code: "BRIDGE_UNREACHABLE", detail: error.message }
    );
  }

  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }

  if (response.status === 404) {
    throw new BridgeError(
      payload.error || "The website does not know that booking. It may have been removed, or the website was restarted and no longer holds it in memory.",
      { status: 404, code: "NOT_FOUND" }
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new BridgeError(
      "The website refused the CMS's token. INTERNAL_BRIDGE_TOKEN must be the same value in .env and ict-cms/.env, and the website must be restarted after changing it.",
      { status: 401, code: "BAD_TOKEN" }
    );
  }
  if (response.status === 503 && payload.code === "BRIDGE_CLOSED") {
    throw new BridgeError(
      payload.error || "Booking decisions are switched off on the website: INTERNAL_BRIDGE_TOKEN is not set in its .env.",
      { status: 503, code: "BRIDGE_CLOSED" }
    );
  }
  if (!response.ok) {
    throw new BridgeError(payload.error || `The website answered HTTP ${response.status}.`, {
      status: response.status,
      code: payload.code || ""
    });
  }
  return payload;
}

/** The booking as the website holds it, including its Zoom state. */
async function readBooking(id) {
  const payload = await call(`/api/meetings/${encodeURIComponent(id)}`);
  return payload.meeting;
}

/**
 * Accept or decline. `action` is "accept" or "decline"; `note` is the message
 * the client receives. Returns the website's answer:
 *
 *   { meeting, zoom: { configured, created, error }, emailed, emailError }
 */
async function decideBooking(id, { action, note = "", notify = true, author = "" }) {
  return call(`/api/meetings/${encodeURIComponent(id)}/decide`, {
    method: "POST",
    body: { action, note, notify, author }
  });
}

module.exports = {
  bridgeConfigured,
  bridgeProblem,
  readBooking,
  decideBooking,
  BridgeError
};
