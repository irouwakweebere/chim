/**
 * Email, for the CMS.
 *
 * Only one message matters here: the password-reset link. It has to reach a
 * person who is locked out, so it cannot be "show it on screen" — that would
 * mean anyone who types someone else's address gets their reset link.
 *
 * The Center already sends mail through EmailJS, with a template they control
 * in EmailJS's dashboard. This uses the same service, template and keys so
 * there is one place to edit the wording of every email the Center sends.
 *
 * If EmailJS is not configured the CMS does NOT pretend to have sent anything:
 * it says so, and the director can still set a password from the Staff tab.
 */

const config = require("./bridge-config");

const TIMEOUT_MS = 15_000;

/* EmailJS keys come from ict-cms/.env. They are the same values the website
   holds; keeping a copy here avoids importing the website's server. */
function pick(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return "";
}

const mail = {
  serviceId: pick("EMAILJS_SERVICE_ID"),
  templateId: pick("EMAILJS_TEMPLATE_ID"),
  publicKey: pick("EMAILJS_PUBLIC_KEY", "EMAILJS_USER_ID"),
  privateKey: pick("EMAILJS_PRIVATE_KEY"),
  apiUrl: pick("EMAILJS_API_URL") || "https://api.emailjs.com/api/v1.0",
  fromName: pick("EMAILJS_FROM_NAME") || "ICT Innovation Center"
};

function mailConfigured() {
  return Boolean(mail.serviceId && mail.templateId && mail.publicKey);
}

/** Why mail cannot be sent, in words an operator can act on. Empty when it can. */
function mailProblem() {
  if (mailConfigured()) return "";
  const missing = [];
  if (!mail.serviceId) missing.push("EMAILJS_SERVICE_ID");
  if (!mail.templateId) missing.push("EMAILJS_TEMPLATE_ID");
  if (!mail.publicKey) missing.push("EMAILJS_PUBLIC_KEY");
  return `Email is not configured in ict-cms/.env: ${missing.join(", ")} ${
    missing.length > 1 ? "are" : "is"
  } missing.`;
}

/**
 * Send one message.
 *
 * `variables` are passed straight to the EmailJS template, so a template can
 * use `heading`, `message`, `details_html` or its own names without this file
 * knowing about them.
 */
async function send({ to, subject, text, heading = "", variables = {} }) {
  if (!mailConfigured()) {
    return { ok: false, error: mailProblem(), code: "MAIL_NOT_CONFIGURED" };
  }

  const templateParams = {
    to_email: to,
    to_name: "",
    subject,
    message: text,
    heading,
    reply_to: pick("EMAILJS_REPLY_TO", "CMS_ADMIN_EMAIL") || "ict@unn.edu.ng",
    from_name: mail.fromName,
    ...variables
  };

  let response;
  try {
    response = await fetch(`${mail.apiUrl}/email/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service_id: mail.serviceId,
        template_id: mail.templateId,
        user_id: mail.publicKey,
        ...(mail.privateKey ? { accessToken: mail.privateKey } : {}),
        template_params: templateParams
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (error) {
    const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      code: timedOut ? "MAIL_TIMEOUT" : "MAIL_UNREACHABLE",
      error: timedOut
        ? "The email service did not answer in time."
        : `Could not reach the email service: ${error.message}`
    };
  }

  if (response.ok) return { ok: true };

  const body = await response.text().catch(() => "");
  return {
    ok: false,
    code: "MAIL_REFUSED",
    status: response.status,
    error: `The email service refused the message (${response.status})${
      body ? `: ${body.slice(0, 200)}` : "."
    }`
  };
}

module.exports = { send, mailConfigured, mailProblem };
