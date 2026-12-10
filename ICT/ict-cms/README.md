# ICT Innovation Center — Content Management

**This is a separate website from the public site.**

| | Where | Port |
|---|-------|------|
| Public site | `../server.js` | 3000 |
| **This CMS** | `server.js` (here) | 4000 |

They are two applications that share one database. Neither imports the other,
and either can be restarted without touching the other.

## Run it

```bash
cd ict-cms
node server.js
```

Then open **http://localhost:4000**.

Requires Node.js 18.17 or later. No dependencies, no build step.

## Configure it

Everything lives in `.env` in this folder — see `.env.example` for the
template. The public site has its own `.env` one level up and never reads this
one.

| Variable | What it does |
|----------|--------------|
| `SUPABASE_URL` | Supabase project URL. The same project the site uses |
| `SUPABASE_SECRET_KEY` | `service_role` key. Server-side only |
| `CMS_PORT` | Port to listen on. Default `4000` |
| `ALLOW_IFRAME` | `1`. Set `0` to refuse being displayed in any frame at all |
| `SITE_URL` | Address of the public site, for the sidebar link |
| `CMS_ADMIN_EMAIL` | Email of the first editor account |
| `CMS_ADMIN_PASSWORD` | Its password, 10 characters or more |

The first account is created on the first start. Leave the password empty and
one is generated and printed once in the terminal; it is never written to disk.

## Who sees what

Every account belongs to a unit. That unit decides what the person sees when
they sign in, and the server enforces it — not the browser.

| | A **unit officer** | The **director** (administrator) |
|---|---|---|
| Lands on | Their own unit's request queue | **Approvals** — what is waiting for them |
| Sees requests from | Their unit only, **after approval** | Every unit, including unapproved |
| Tabs | **Requests** | Everything below |
| Approving | Cannot approve anything | The only account that can |
| Content | Read-only | Edits it |
| Units, Training | Hidden | Edits them |
| Staff accounts | Hidden | Creates and manages them |

## The approval chain

A request does not reach a unit until the director lets it through.

```
visitor books / submits
        │
        ▼
   ┌─────────┐   director presses     ┌──────────┐
   │   new   │──────── Approve ───────▶│ approved │
   └─────────┘                        └──────────┘
        │                                   │
        │ director presses                  │ unit officer presses
        │ Decline                           │ Accept  →  Zoom creates the meeting
        ▼                                   ▼
    ┌──────────┐                      ┌──────────┐
    │ declined │◀───── Release ───────│ accepted │  (link held, not sent)
    └──────────┘                      └──────────┘
                                            │
                                            │ officer presses Send
                                            ▼
                                       ┌────────┐
                                       │  sent  │  client has the link
                                       └────────┘
```

The gate is enforced in the API, not the screen:

- A unit officer listing their queue never sees a booking that is still `new`.
- Asking for it by its reference answers **404**, exactly as another unit's
  request would, so nothing is revealed about whether it exists.
- `approve` is refused for anyone who is not an administrator.

Nothing is emailed to the client when the director approves. The client hears
once, when the officer presses **Send** with the link in hand.

A Portal officer signing in sees the Portal queue and nothing else. If they
ask the server for another unit's queue, or guess the id of another unit's
request, they get `403` or `404` — the check is in the API, so a hand-written
request fares no better than the browser.

The one exception is content: a unit officer can read the site's text (so they
can see what the site says about their unit) but cannot change it, because the
wording is shared by the whole Center.

## What it does

- **Overview** — counts, by desk and by status, and whether the database is up
- **Requests** — every visitor submission: portal tickets, meeting bookings and
  the seven unit request forms. Triage with a status and an internal note
- **Content** — the words on the public site: hero, units, contact, footer
- **Units** — the nine unit cards
- **Training** — the courses and their fees
- **Staff** — who can sign in, which unit they answer for, their password

## Creating staff logins

An administrator opens **Staff** and fills in a name, email, unit and first
password. That person can sign in immediately and lands on their unit's queue.

- **New password** — for when someone forgets theirs. It is shown to the admin
  once, and never again: only a hash is stored.

Every password field has an **eye** button. Press it to read what you are
typing and press it again to hide it. It works with the keyboard too: Tab to
it, then Enter or Space. The icon always shows what the press will do — an open
eye means "show", a crossed eye means "hide".
- **Disable** — stops the account signing in without deleting its history.
- **Administrator** checkbox — for the few people who need to see every unit.
  Leave it off for unit staff.

The first account, created on first start, is an administrator.

Saving content writes to the database. The public site reads it on its next
request, so a change appears there within a few seconds without either
application knowing about the other.

## Files

```
server.js    HTTP, pages, assets, security headers, startup
api.js       every /api route; the only code that writes
db.js        the only file that talks to the database
auth.js      passwords, sessions, lockout
index.html   the app shell
style.css    the design
app.js       the client
```

## Read the main README

`../README.md` covers the database layout, the security model and how the two
applications fit together.
