/**
 * What the bridge needs to know.
 *
 * `server.js` already reads `ict-cms/.env` into `process.env` before anything
 * else loads, so this module only has to pick the two values out. It stays
 * separate so `api.js` can ask whether the bridge is open without importing
 * the server, and so tests can set the variables directly.
 */

function pick(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== "") return String(value).trim();
  }
  return "";
}

const config = {
  // Where the public website listens. There is deliberately no default: a
  // wrong guess here would send real decisions to the wrong deployment, so an
  // unset WEBSITE_URL closes the bridge instead.
  url: pick("WEBSITE_URL", "CMS_WEBSITE_URL").replace(/\/+$/, ""),
  // Shared with the website's .env. Empty means decisions are switched off.
  token: pick("INTERNAL_BRIDGE_TOKEN")
};

module.exports = config;
