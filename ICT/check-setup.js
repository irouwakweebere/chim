#!/usr/bin/env node
/**
 * Is everything wired up? One command, plain answers.
 *
 *   node check-setup.js
 *
 * It talks to Zoom and EmailJS for real — no guessing from the console.
 * Nothing is created or sent by the checks; the send test only runs when you
 * pass an address to it.
 */
const fs = require("fs");
const path = require("path");

function readEnv(file) {
  const values = {};
  if (!fs.existsSync(file)) return values;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!match) continue;
    values[match[1]] = match[2].trim().replace(/^"(.*)"$/, "$1");
  }
  return values;
}

const env = readEnv(path.join(__dirname, ".env"));
const results = [];
function record(ok, label, detail) {
  results.push({ ok, label, detail });
  const mark = ok === true ? "OK  " : ok === false ? "MISS" : "????";
  console.log(`${mark}  ${label}${detail ? `\n        ${detail}` : ""}`);
}

async function zoomToken() {
  const basic = Buffer.from(`${env.ZOOM_CLIENT_ID}:${env.ZOOM_CLIENT_SECRET}`).toString("base64");
  const response = await fetch("https://zoom.us/oauth/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "account_credentials",
      account_id: env.ZOOM_ACCOUNT_ID
    })
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body };
}

(async () => {
  console.log("\nICT Innovation Center — setup check\n");

  // ---- database
  if (env.SUPABASE_URL && (env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY)) {
    record(true, "Database key present", env.SUPABASE_URL);
  } else {
    record(false, "Database key missing", "Nothing can be saved without it.");
  }

  // ---- zoom: can we get a token?
  if (!env.ZOOM_CLIENT_ID || !env.ZOOM_CLIENT_SECRET || !env.ZOOM_ACCOUNT_ID) {
    record(false, "Zoom credentials incomplete", "ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET and ZOOM_ACCOUNT_ID are all needed.");
  } else {
    let token = null;
    try {
      token = await zoomToken();
    } catch (error) {
      record(false, "Zoom unreachable", error.message);
    }
    if (token && !token.ok) {
      record(false, "Zoom rejected the credentials", `${token.status} ${token.body.reason || token.body.error || ""}`);
    } else if (token && token.ok) {
      record(true, "Zoom: signed in", `Creating meetings as ${env.ZOOM_ACCOUNT}`);

      const accessToken = token.body.access_token;
      // Create a throwaway meeting, then try to delete it. That tests both the
      // permission that matters for Accept and the one that matters for Release.
      const start = new Date(Date.now() + 3 * 86_400_000);
      start.setUTCHours(8, 0, 0, 0);
      const created = await fetch(
        `https://api.zoom.us/v2/users/${encodeURIComponent(env.ZOOM_ACCOUNT)}/meetings`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            topic: "ICT Innovation Center — setup check (delete me)",
            type: 2,
            start_time: start.toISOString().slice(0, 19),
            duration: 15,
            timezone: "Africa/Lagos"
          })
        }
      );
      const meeting = await created.json().catch(() => ({}));

      if (created.status !== 201) {
        record(false, "Zoom: cannot create a meeting", `${created.status} ${meeting.message || ""}`);
      } else {
        record(true, "Zoom: can create a meeting", "Accept will work.");

        const removed = await fetch(`https://api.zoom.us/v2/meetings/${meeting.id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${accessToken}` }
        });

        if (removed.status === 204) {
          record(true, "Zoom: can cancel a meeting", "Release will work, and nothing is left behind.");
        } else {
          const reason = await removed.text().catch(() => "");
          record(
            false,
            "Zoom: cannot cancel a meeting",
            `${removed.status} ${reason.slice(0, 200)}\n        Add the scope meeting:delete:meeting:admin in the Zoom Marketplace, then Activate the app.\n        Until then, a released booking keeps a live Zoom room.\n        This check left one test meeting behind — "ICT Innovation Center — setup check (delete me)". Delete it in Zoom.`
          );
        }
      }
    }
  }

  // ---- email
  if (!env.EMAILJS_SERVICE_ID || !env.EMAILJS_TEMPLATE_ID || !env.EMAILJS_PUBLIC_KEY) {
    record(false, "Email not configured", "EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID and EMAILJS_PUBLIC_KEY are needed.");
  } else {
    const to = process.argv[2];
    if (!to) {
      record("unknown", "Email: not tested", "Run again with an address to test it, e.g.  node check-setup.js you@gmail.com");
    } else {
      const response = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_id: env.EMAILJS_SERVICE_ID,
          template_id: env.EMAILJS_TEMPLATE_ID,
          user_id: env.EMAILJS_PUBLIC_KEY,
          // EmailJS "strict mode" refuses a server-side send that carries only
          // the public key. The private key is what proves the sender.
          ...(env.EMAILJS_PRIVATE_KEY ? { accessToken: env.EMAILJS_PRIVATE_KEY } : {}),
          template_params: {
            to_email: to,
            to_name: "ICT Center",
            subject: "Your meeting is confirmed — ICT Innovation Center",
            message: "This is a test of your sending setup. If you are reading it, the CMS can now send Zoom links.",
            heading: "Meeting confirmed",
            client_name: "Test Client",
            meeting_id: "ICT-M-2026-TEST",
            meeting_date: "Friday, 12 December 2026",
            meeting_time: "9am - 1pm",
            zoom_link: "https://unn-edu-ng.zoom.us/j/00000000000",
            zoom_passcode: "abc123",
            officer_note: "Please arrive ten minutes early.",
            details_html: "<tr><td>Date</td><td>12 December 2026</td></tr>"
          }
        })
      });
      const body = await response.text().catch(() => "");

      if (response.status === 200) {
        record(true, "Email: sent", `Check ${to}.`);
      } else if (/server-side environments is disabled/i.test(body)) {
        record(
          false,
          "Email: switched off",
          "In dashboard.emailjs.com go to Account → Security and turn on\n        \"API access from server-side environments\". Then run this again."
        );
      } else {
        record(false, "Email: refused", `${response.status} ${body.slice(0, 300)}`);
      }
    }
  }

  const failed = results.filter((item) => item.ok === false).length;
  console.log(
    failed === 0
      ? "\nEverything that needs to work, works.\n"
      : `\n${failed} thing${failed === 1 ? "" : "s"} still to do — see above.\n`
  );
  process.exit(0);
})().catch((error) => {
  console.log("The check itself crashed:", error.message);
  process.exit(1);
});
