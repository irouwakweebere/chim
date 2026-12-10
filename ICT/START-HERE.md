# ICT Innovation Center — start here

Two applications in this folder:

| Folder | What it is | Runs on |
| --- | --- | --- |
| `ICT/` (this folder) | The public website | http://localhost:3000 |
| `ICT/ict-cms/` | The CMS (staff side, separate site) | http://localhost:4000 |

They share one database. They do **not** share a server, a session, or a `.env` file.

Nothing to install — no `npm install`. Node 18 or newer and that's it.

---

## 1. Start the public website

Open a terminal in **this** folder and run:

```
node server.js
```

Wait for: `listening on http://localhost:3000` — then open http://localhost:3000

## 2. Start the CMS

Open a **second** terminal in the `ict-cms` folder and run:

```
node server.js
```

Wait for: `listening on http://localhost:4000` — then open http://localhost:4000

Both must be running at once. The site stays up; the CMS is what you edit with.

---

## Signing in

| Who | Email | Password | Lands on |
| --- | --- | --- | --- |
| Director | `admin@unn.edu.ng` | `ict-center-admin-2026` | Requests (approvals) |
| Editor | `irouwakweebere@gmail.com` | `ict-center-admin-2026` | Requests |

Change these passwords before anyone else uses the system.

Also on the sign-in screen:

- **Create an account** — self-registration. The unit you pick sees the request only after the director approves it.
- **Forgot password** — type your email, a link arrives by email, set a new one. The link works once and expires in one hour. A new link cancels the old one.

---

## Passwords and links

`ICT/.env` (public site) and `ICT/ict-cms/.env` (CMS) hold the keys. They are already filled in.

| Key | What it does |
| --- | --- |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | the database |
| `EMAILJS_*` | sending email |
| `ZOOM_*` | creating Zoom meetings |
| `CMS_ADMIN_*` | the first CMS account created on boot |

**Keep both `.env` files private.** Anyone holding them can read and change your database. Do not commit them, do not put them in a public repository, do not paste them in a chat.

To change the port, set `PORT` (site) or `CMS_PORT` (CMS) in the matching `.env`.

---

## If something looks wrong

**"Port 3000 is already in use"** — the site is already running. Use the window that is already open, or stop the other process.

**"Port 4000 is already in use"** — same thing for the CMS.

**Sign-in says the password is wrong** — check you are on the CMS address (port 4000), not the public site (port 3000). The public site has no sign-in.

**Email does not arrive** — EmailJS is on a free plan (about 200 a month) and can only send to the address you verified in the EmailJS dashboard. Check the spam folder too.

**The CMS signs me out when I click a tab** — you are on an old build. This folder is the fixed one; restart with `node server.js`.

---

## What is where

```
ICT/
  server.js          the public website
  index.html         its pages
  app.js             its scripts
  styles.css         its styling
  assets/            icons
  db.js              database helpers for the site
  ict-cms/
    server.js        the CMS
    index.html       the CMS screen
    app.js           the CMS scripts
    style.css        the CMS styling
    api.js           every CMS route
    auth.js          sign-in sessions
    db.js            database helpers for the CMS
    mail.js          sends the password emails
    bridge.js        talks to the public site
```

That is everything. No build step, no install, no missing folder.
