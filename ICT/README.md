# ICT Innovation Center

The website and request-intake service for the **ICT Innovation Center,
University of Nigeria, Nsukka**.

This repository holds **two separate applications** that share one database:

| | Folder | Port | What it is |
|---|--------|------|------------|
| **Public site** | `ICT/` | 3000 | What visitors see. Reads content, accepts requests. |
| **CMS** | `ICT/ict-cms/` | 4000 | What staff use. Edits content, answers requests. |

They are deployed, started, stopped and restarted independently. Neither one
imports the other. If the CMS is down, the public site serves exactly as it
did. The only thing they share is the database.

Built with plain HTML, CSS and JavaScript on the front end and a
dependency-free Node.js server on the back end. There is no build step, no
package manager and no framework — the whole system is the files in this
repository.

---

## What the site does

The Center runs **nine service units**. The website is the single front door to
all of them:

| # | Unit | What a visitor can do |
|---|------|-----------------------|
| 1 | Website Unit | **Request a UNN student email** (`/?page=website`), or contact the team about the university website |
| 2 | Webometrics Unit | **Ask for Google Scholar / ORCID help** (`/?page=webometrics`), or enquire about research visibility work |
| 3 | Customer Service | Ask for help with results and ICT services |
| 4 | Innovation Unit | Request a meeting (facility or on-site) · register for a UNN ID card |
| 5 | Training Unit | Compare courses and register for Basic Computer or Coding |
| 6 | Networking Unit | Report network and Wi-Fi issues |
| 7 | Hardware Unit | Request a repair assessment |
| 8 | Software Unit | Commission a website build |
| 9 | Portal Unit | Get UNN student-portal support |

Every request form is validated in the browser **and** on the server, then
written to the database and delivered to the Center's inbox as a formatted
email. It appears in the CMS **Requests** queue, where staff answer it.

### Key interactions

- **Unit showcase** — a hierarchical grid (one large tile, then standard tiles)
  showing five units at a time. A single arrow sits under the grid; pressing it
  flips the cards to the remaining four units and reveals the reverse arrow on
  the opposite side.
- **Directional card flip** — cards turn edge-on in a staggered wave, right to
  left when moving forward and left to right when moving back. Honours
  `prefers-reduced-motion`.
- **Single-page navigation** — each unit is a real, linkable page
  (`/?page=portal`), with working back/forward buttons and per-page titles.
- **Accessible by default** — skip link, keyboard focus management, labelled
  form controls, live-region status messages, mobile menu with `aria-expanded`.

---

## Student portal service desk

The Portal Unit is not just a contact form. It runs a four-step workflow
(`/?page=portal`) so a portal problem is verified, paid for where a fee
applies, and submitted; it then lands in the CMS requests queue, where staff
triage it. The CMS is described in [Content management](#content-management-cms).

### Where the student records come from

Every lookup — on screen and on the server — reads from **one record store**:

- **Built-in sample roster (default).** `server.js` ships with
  `SAMPLE_STUDENT_TABLE`: 48 invented students across Computer Science,
  Engineering, the Sciences, Social Sciences, Business Administration, Law,
  Arts, Education, Agriculture and the health programmes. Each row carries
  registration number, full name, department, faculty, programme, gender,
  phone, email and level.

  **This is not the university register.** Everything that touches it says so:
  the startup banner prints `SAMPLE — set STUDENT_RECORDS_FILE`, the portal
  panel is titled *Sample student records*, and the API marks the response
  `"sample": true`. That panel lists all 48 records with a filter box; picking
  a row fills the registration number and name and runs the search, so the
  search can be exercised before an export exists.

- **The real register.** Set `STUDENT_RECORDS_FILE` to a JSON array of objects
  with the same fields (an object with a `students` array also works). The
  sample panel and its endpoint switch themselves off — `GET
  /api/portal/students` answers `403` — because real student data must not be
  browsable.

The list endpoint is also unavailable when `NODE_ENV=production`, even if the
sample table is still in place.

### The student side

| Step | What happens |
|------|--------------|
| 1. Your details | The student types a **registration number** and their full name. The server finds the record and **compares the typed name with the name on file** — tolerant of surname-first order, letter case, extra spaces and a single typo, but strict about a different person. A mismatch stops the flow with a specific message. |
| 2. Choose issue | Eight issues are offered, each labelled with its fee. The confirmed student record (name, department, phone, email) is shown again so the student checks it before continuing. **The page makes no promise about a visit** — that decision belongs to the Portal Unit. |
| 3. Payment (only when the issue carries a fee) | Two methods: **card** (hosted-style checkout page, receipt/invoice afterwards) or **bank transfer** (the Center's account, with receipt upload). |
| 4. Your problem | A short description, then submit. The ticket number, fee status and payment confirmation are shown on screen and in a printable invoice, together with a plain statement of what happens next: the Portal Unit reads the request and emails the outcome. |

Nothing about the issue itself tells the student whether to travel. Whoever
answers the ticket decides that, and their reply says so.

### Where a ticket goes

A submitted ticket is written to the database and appears in the CMS under
**Requests**, tagged `portal`. Opening it shows the student's record, the issue,
the fee and payment state, the description, and every field the form collected.
From there a member of staff sets a status and writes an internal note; the
change and note are appended to the ticket's history.

`resolved` / `visit` outcomes recorded by the old desk are mapped to `closed`
and `in-progress` respectively, so nothing depends on the desk existing.

## Innovation Unit meeting bookings

The Innovation page offers two buttons: **Book a meeting with us** and the
**UNN ID card** portal. The booking flow keeps the original request form and
adds a calendar in front of it:

| Step | What happens |
|------|--------------|
| 1. Where | **Book a meeting with our facilities** (at the ICT Center) or **book with us outside** (we come to you) |
| 2. Date | A month calendar with every bookable day, coloured by how much of the day is left. Days with no free slot are closed. |
| 3. Time | **Four-hour blocks: 9am – 1pm or 10am – 2pm.** A block the Zoom room already holds is marked **Taken** and cannot be selected. |
| 4. Details | The existing form: name, gender, phone, email, department, and the site address for outside visits, plus the purpose of the meeting. |

Bookings are one per **date + block**, and the Zoom room is shared, so a block
taken at the Center is also closed for outside visits on that day. The check runs
again when the request is submitted, so two clients opening the calendar at the
same moment cannot both win: the second receives `409` and the calendar reloads
with the block already taken. Declined bookings release it again.

The request goes to the **Innovation dashboard**, which shows the date, the
four-hour frame, the section, the Zoom room and the client's details. The officer
presses **Accept** or **Decline**:

- **Accept reserves the room.** The block is booked for that date, the
  reservation time is stored, the dashboard card reads *reserved*, and the
  client's confirmation email carries the time frame, the room, the Zoom account
  and — when `ZOOM_LINK` is set — the join link.
- **Decline** frees the block for another client and emails the client.

An editable email is drafted from the decision and **Send** saves it and emails
the client. Payment is **never taken on the site** — the accepted email says it
is paid onsite, and the officer can arrange it in the same reply.

### Zoom — the second press

Accepting a request sends the confirmation email and holds the block. Zoom is a
separate, deliberate step, because creating a meeting is an action on the
Center's own account and should not be a side effect of replying.

After the email is sent, the accepted card shows a **Zoom** panel with its
account — `ict.zoom1@unn.edu.ng` — and a **Put it on Zoom** button. Pressing it
creates a real scheduled meeting on that account:

| What is sent to Zoom | Value |
|----------------------|-------|
| `POST /users/{email}/meetings` | the account address, so the meeting belongs to it |
| `type` | `2` — a scheduled meeting |
| `start_time` | the booking date and the block's start hour, `Africa/Lagos` |
| `duration` | `240` — the four-hour block |
| `topic` | `ICT Innovation Center — <client name>` |
| `agenda` | reference, department, officer note, client email |
| `settings` | join before host, no waiting room, host and participant video |

Once Zoom answers, the panel flips to **On Zoom** and shows the meeting ID, the
passcode, the join link (one press to copy) and **Start as host**. The card's
Zoom row reads *on Zoom just now* instead of *reserved*. The follow-up email to
the client carries the meeting ID, passcode and join link, and it is only sent
if Zoom actually created the meeting — a failure never emails a link that does
not exist. Pressing the button twice does not create a second meeting.

#### Connecting the account

Zoom cannot be driven from an email address alone. The account needs a
**Server-to-Server OAuth** app and a paid plan. Three values come out of it:

| Value | Where it comes from | Looks like |
|-------|--------------------|------------|
| `ZOOM_ACCOUNT_ID` | the app's **App Credentials** page | `qQQ9x8VvR…` |
| `ZOOM_CLIENT_ID` | the same page | `aBcDeFgHiJkL…` |
| `ZOOM_CLIENT_SECRET` | the same page | `xY9zW8vU7t…` |

Steps, once, as the account **owner or admin** of `ict.zoom1@unn.edu.ng`:

1. Sign in at <https://marketplace.zoom.us> with that account.
2. **Develop → Build App → Server-to-Server OAuth → Create.** Name it
   *ICT Innovation Center*.
3. **Scopes → Add Scopes**, add **`meeting:write:meeting:admin`**. (Older
   accounts show it as **`meeting:write:admin`**.) Read-only scopes are not
   needed — the app only creates meetings.
4. **Activation → Activate your app.** An inactive app returns `401` no matter
   how correct the credentials are.
5. Copy **Account ID**, **Client ID** and **Client Secret** from App Credentials.

Then put them in `.env` in the project folder (already git-ignored) and restart:

```bash
ZOOM_ACCOUNT="ict.zoom1@unn.edu.ng"
ZOOM_ACCOUNT_ID="…"
ZOOM_CLIENT_ID="…"
ZOOM_CLIENT_SECRET="…"
```

The same three can be exported as environment variables instead; `.env` is just
the version that survives a restart.

With those set, the startup banner reads *API connected, meetings are created on
Zoom*. Without them the booking is still recorded and the dashboard says so in
plain words — it never shows a button that cannot work, and it never claims a
meeting exists when it does not.

**Failure is explained, not swallowed.** A wrong secret, a missing scope, a
licence that cannot schedule, an unknown user, rate limiting and an unreachable
Zoom each produce a specific sentence on the card (for example *"The Zoom app is
not allowed to do this (code 4711). Add the meeting:write scope…"*), and the
message is stored on the booking so it survives a refresh. The officer can press
**Try Zoom again** after fixing the cause.

## Website Unit — student email creation

`/?page=website` (reachable from the Website Unit card) collects everything the
officer needs: full name, gender, registration number, phone, personal email,
**the address to create (must be `@unn.edu.ng`)**, department, faculty, level,
programme, purpose and notes. The request is emailed to the Website Unit inbox
and appears on the **Website dashboard** as `ICT-W-YYYY-NNNN`. Closing it drafts
the “your UNN email is ready” email with the address and the sign-in link.

A wrong domain is refused in the browser and again on the server, so nobody
files a request for a `gmail.com` address.

## Webometrics Unit — Scholar and ORCID help

`/?page=webometrics` is written for lecturers and researchers: create a Google
Scholar account, recover one, update a profile, set up or recover an ORCID iD,
fix a missing or misattributed publication, or anything else. A recovery or
update request **requires the profile link**, and the field turns required the
moment that option is chosen. Requests arrive on the **Webometrics dashboard**
as `ICT-WM-YYYY-NNNN`; closing one emails the lecturer the outcome.

### Nothing is lost

Tickets, bookings and unit requests are written to the database as they
happen, so a refresh or a server restart reloads the same list from the source
of truth. With no database configured they append to `data/*.ndjson` instead
and the latest line per id is replayed on boot, exactly as before.

### Payments and PCI scope

The site never collects card numbers, expiry dates or CVVs, and it has no
built-in checkout of its own. Card payment is **OPay's hosted cashier**:

1. The portal asks the server for a payment. The server calls OPay's
   `POST /api/v1/international/cashier/create` (amount in **kobo**, `expireAt`
   in **minutes**) using `OPAY_PUBLIC_KEY` as the bearer token.
2. The student is sent to the `cashierUrl` OPay returns. The card is entered on
   OPay's page, never here.
3. OPay sends them back to `/?page=portal&payment=…`. The portal asks the server
   for the status, and the server re-reads it from OPay
   (`POST /cashier/status`, signed with `OPAY_PRIVATE_KEY`, HMAC-SHA512).

A payment is marked paid **only** when OPay says `SUCCESS`. The
`POST /api/payments/opay/callback` webhook cannot mark anything paid on its own:
it checks the `sha512` signature first, then re-queries the status API, so a
forged callback changes nothing. Only the reference comes back to this server,
which is what keeps the Center out of PCI-DSS scope.

### Demonstration checkout (no OPay keys)

When `PAYMENT_MODE=opay` (the default) but no `OPAY_*` keys are present, the
card option opens a **demonstration checkout** at `/pay/:reference` so the
four-step portal flow can be walked end to end in front of an audience. It is
labelled in three independent places:

| Where | What it says |
|-------|--------------|
| Payment step | A *Demo mode* banner: "no money moves, no card details are collected and nothing is charged" |
| Card tile | "Demonstration checkout — no money moves, nothing is charged" |
| Checkout page | A banner, and the button reads **Mark as paid (demo)** |
| The data | `payment.provider = "demo"`, `payment.demo = true`; the CMS shows **Demo paid**, never "Paid" |

It is impossible to reach in the two cases where it would be wrong:

- **`PAYMENT_MODE=onsite`** — card payments are off on purpose; the request
  returns `503` with `"onsite": true` and the student is sent to the counter.
- **OPay keys present** — `/pay/:reference` returns `404` and the student is
  handed to OPay's hosted cashier instead.

`GET /api/health` reports `demoPayments` alongside `cardPayments`, so the state
is never a guess.

**With `PAYMENT_MODE=onsite` the card option is switched off.** The portal says
so on the payment tile, and a card request returns `503` with `"onsite": true`;
the student is told to pay at the ICT Center and use the transfer/receipt path.
Nothing ever pretends a card was charged.

---

## Quick start

Requires **Node.js 18.17 or newer**. There is nothing to install.

```bash
node server.js
```

Open <http://localhost:3000>.

### Running it

There is one way to run the site: **`node server.js`**, then open
<http://localhost:3000>.

The browser talks to that process for everything — student lookup, payments,
tickets, bookings and all nine dashboards. There is no second, in-browser mode:
a page opened as `file://` now says plainly that it cannot reach its server and
tells you to run `node server.js`. It does not invent records, tickets or
request numbers, and there is no demo badge to dismiss.

What works with **no configuration at all**:

- every page, form, portal step and dashboard;
- tickets, bookings and unit requests, saved to `data/`;
- the nine dashboards, including the live stream.

What needs a key, and says so on screen until one is added:

| Feature | Without a key | With a key |
|---------|---------------|------------|
| Email | Notices are written to `data/submissions/`; the site says the notice was **stored**, not sent | Sent through Resend |
| Card payment | The card opens a **labelled demo checkout** — no money moves — so the flow can still be demonstrated | The student is handed to OPay's cashier |
| Zoom meeting | The booking is held, the meeting is **not** created, and the CMS record says so | Meeting created on `ict.zoom1@unn.edu.ng` |
| Student records | 48 sample records, labelled as sample everywhere | Real export via `STUDENT_RECORDS_FILE` |

The CMS shows the same thing on its **Overview** tab: the database label, and
whether it is answering.

The per-unit access codes are gone, along with the desk they opened. Sign-in to
the CMS uses a real account (see [Content management](#content-management-cms)).

### Run with email delivery

Create a `.env` file in this folder (it is already git-ignored):

```env
RESEND_API_KEY=re_xxxxxxxx
RESEND_FROM_EMAIL=website@your-verified-domain.com
INNOVATION_EMAIL=ict@unn.edu.ng
```

`RESEND_FROM_EMAIL` must be an address on a domain verified in
[Resend](https://resend.com). Restart the server; the console prints which
delivery channel is active.

### Run the CMS

The CMS is a second application with its own folder and its own settings.

```bash
cd ict-cms
node server.js          # → http://localhost:4000
```

On its first start it creates the account named in `ict-cms/.env`:

```env
SUPABASE_URL=https://<project>.supabase.co
SUPABASE_SECRET_KEY=<service_role key>
CMS_PORT=4000
SITE_URL=http://localhost:3000
CMS_ADMIN_EMAIL=admin@unn.edu.ng
CMS_ADMIN_PASSWORD=<at least 10 characters>
```

Leave `CMS_ADMIN_PASSWORD` empty and the CMS generates one and prints it once —
it is never written to disk. `SITE_URL` only powers the "View the public site"
link.

The two processes are independent, so run them in two terminals:

```bash
node server.js            # public site   :3000
cd ict-cms && node server.js   # CMS      :4000
```

If the CMS has no database it still serves its sign-in page and says, in a
sentence, that there is nothing to manage.

---

## Configuration

All configuration is optional and read from the environment or a local `.env`.

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `NODE_ENV` | `development` | Set to `production` on a live server |
| `INNOVATION_EMAIL` | `ict@unn.edu.ng` | Inbox that receives every submission |
| `RESEND_API_KEY` | — | Resend API key |
| `RESEND_FROM_EMAIL` | — | Verified sender address |
| `EMAIL_MODE` | `auto` | `auto` (email, else local store) · `resend` (email only) · `file` (local only) |
| `ALLOWED_ORIGINS` | — | Extra origins allowed to POST to the API, comma separated |
| `DATA_DIR` | `./data` | Where the local submission and portal stores live |
| `SUPABASE_URL` | — | Supabase project URL. With `SUPABASE_SECRET_KEY`, the site reads content from the database and writes requests to it |
| `SUPABASE_SECRET_KEY` | — | Supabase `service_role` key. Server-side only; never sent to a browser |
| `ALLOW_IFRAME` | `1` | The page may be shown in a hosting preview pane. Set `0` to restore `X-Frame-Options: DENY` for a standalone deployment |
| `FRAME_ANCESTORS` | `https: http:` | CSP hosts allowed to frame the page, e.g. `https://*.e2b.app` |
| `ZOOM_ACCOUNT` | `ict.zoom1@unn.edu.ng` | The Zoom account meetings are created on |
| `ZOOM_ACCOUNT_ID` | — | Server-to-Server OAuth account ID (all three Zoom values are needed together) |
| `ZOOM_CLIENT_ID` | — | Server-to-Server OAuth client ID |
| `ZOOM_CLIENT_SECRET` | — | Server-to-Server OAuth client secret |
| `ZOOM_DURATION_MINUTES` | `240` | Length of the meeting created on Zoom |
| `ZOOM_LINK` | — | Optional join-link template; `{room}` and `{date}` are filled in |
| `STUDENT_RECORDS_FILE` | built-in sample roster (48 invented students) | JSON export of student records (registration number, full name, department, faculty, programme, gender, phone, email, level) used by the portal lookup |
| `PAYMENT_MODE` | `opay` | `opay` (hosted card checkout; a labelled demo checkout when no keys are set) · `onsite` (no card payments at all) |
| `OPAY_MERCHANT_ID` | — | OPay merchant ID (all three OPay values are needed together) |
| `OPAY_PUBLIC_KEY` | — | Sent as `Authorization: Bearer <public key>` on cashier/create |
| `OPAY_PRIVATE_KEY` | — | Signs `cashier/status` and verifies webhooks (HMAC-SHA512) |
| `OPAY_BASE_URL` | `https://testapi.opaycheckout.com` | OPay API host. `testapi` = sandbox, `liveapi` = real money |
| `PAYMENT_BANK_NAME`, `PAYMENT_ACCOUNT_NAME`, `PAYMENT_ACCOUNT_NUMBER` | Zenith Bank / ICT Innovation Center, UNN / `1012345678` | Account shown for bank transfers — replace with the Center's official account |

### CMS configuration (`ict-cms/.env`)

Read by the CMS process only. The public site never looks at this file.

| Variable | Default | Description |
|----------|---------|-------------|
| `CMS_PORT` | `4000` | HTTP port for the CMS |
| `CMS_HOST` | `0.0.0.0` | Bind address |
| `SITE_URL` | `http://localhost:3000` | Address of the public site, used by the "View the public site" link |
| `SUPABASE_URL` | — | Same project as the site |
| `SUPABASE_SECRET_KEY` | — | `service_role` key. Without it the CMS says there is nothing to manage |
| `CMS_ADMIN_EMAIL` | — | Email of the first editor account, created on first start |
| `CMS_ADMIN_PASSWORD` | generated, printed once | Password for that account (10 characters or more) |

---

## API

| Method | Route | Purpose |
|--------|-------|---------|
| `POST` | `/api/service-requests` | Contact, software, hardware, portal and training submissions |
| `POST` | `/api/meeting-requests` | Facility and on-site meeting requests |
| `POST` | `/api/unit-requests/website` | Student email (`@unn.edu.ng`) creation request → Website dashboard |
| `POST` | `/api/unit-requests/webometrics` | Google Scholar / ORCID request → Webometrics dashboard |
| `GET` | `/api/meetings/availability` | Bookable days and hourly slots: `?type=facility\|outside&days=120&from=YYYY-MM-DD`. `taken` is per section + date + time |
| `POST` | `/api/meetings` | Book a slot; `409 SLOT_TAKEN` when another client already holds it |
| `GET` | `/api/health` | Readiness probe: status, delivery channel, `cardPayments` (true/false), whether real money moves, uptime |

Student portal:

| Method | Route | Purpose |
|--------|-------|---------|
| `POST` | `/api/portal/lookup` | Verify a registration number and the typed name; returns the record and the issue list |
| `GET` | `/api/portal/issues` | Issue catalogue with fees and visit requirements |
| `GET` | `/api/portal/students` | Sample roster only: the built-in records (`"sample": true`), searchable with `?q=`. `403` once a real export is connected or in production |
| `POST` | `/api/portal/payments` | Start a card or transfer payment for an issue |
| `GET` | `/api/portal/payments/:reference` | Payment status (used when the student returns from checkout) |
| `POST` | `/api/payments/opay/callback` | OPay webhook. Verifies `sha512`, then re-reads the status from OPay before marking anything paid; always answers `200` so OPay stops retrying |
| `POST` | `/api/portal/tickets` | Submit the ticket; requires a settled fee where one applies |

The CMS exposes the same kind of commands on **its own server and port**. Every
route below answers `401` without a session cookie; none of them exists on the
public site:

```bash
curl http://localhost:4000/api/overview     # not http://localhost:3000/...
```

| Method | Route | Purpose |
|--------|-------|---------|
| `POST` | `/api/session` | `{email, password}` — sign in, sets the `ict_cms` cookie |
| `GET` | `/api/session` | Who am I, and is the database answering |
| `DELETE` | `/api/session` | Sign out |
| `GET` | `/api/overview` | Counts by status and desk, plus database state |
| `GET` | `/api/content` | Every content block |
| `PUT` | `/api/content/:key` | `{value}` / `{published}` / `{label}` / `{hint}` — update one block |
| `GET` | `/api/collections` | Units, services and courses in one call |
| `GET`/`PUT` | `/api/units/:id` | One unit card: name, tagline |
| `GET`/`PUT` | `/api/courses/:id` | One course: name, fee (naira), duration |
| `GET` | `/api/requests?desk=&status=` | The queue, filtered |
| `GET` | `/api/requests/:id` | One request plus its history |
| `PATCH` | `/api/requests/:id` | `{status, note}` — triage it |

Fees are sent and received in naira over the API and stored in kobo; the
conversion happens in one place.

Every response is JSON. A successful submission returns:

```json
{ "message": "Request sent.", "channel": "email", "reference": null }
```

`channel` is `email` or `file`, so the front end never claims an email was sent
when it was actually stored locally.

### Validation

Each request type has an explicit schema in the **Validation** section of
`server.js`: required fields, maximum lengths, allowed option values, email and
phone formats, and a check for control characters in free text. Invalid input
returns `400` with a human-readable `error`.

The dropdown option lists (`GENDER_OPTIONS`, `WEBSITE_TYPES`, `DEVICE_TYPES`,
`PORTAL_ISSUE_TYPES`) are defined once in `server.js` and copied verbatim into
`index.html`. They must stay identical — if they drift apart, visitors get
confusing rejections. This is enforced by a comment at both sites.

---

## Project files

```
ICT/
├── index.html     All public views: home, the nine unit pages, the student portal, meeting booking
├── styles.css     Design system, layout, responsive rules, animations
├── app.js         Router, unit carousel, mobile menu, form handling, booking calendar
├── server.js      Static file server + request-intake API (all back-end logic)
├── db.js          The only file that talks to the database
├── ict-cms/       THE CMS — a separate application, see below
│   ├── server.js      its own HTTP server, port 4000
│   ├── api.js         its /api routes
│   ├── db.js          its own copy of the database layer
│   ├── auth.js        passwords, sessions, lockout
│   ├── index.html     the app shell
│   ├── style.css      its own design
│   ├── app.js         its client
│   └── .env           its own settings
├── README.md      This file
├── assets/
│   ├── favicon.svg          Tab icon: the "ICT" mark, inline in the HTML too
│   └── apple-touch-icon.png 180px tile for phones and pinned tabs
├── .gitignore     Keeps .env, data/ and logs out of version control
├── .vscode/       Optional VS Code run task
├── image.png      Reference image for the unit grid layout
└── webapp_idea.md Original feature notes for the unit section
```

### The CMS — a separate application

The CMS is **not part of the public site**. It is its own website, in
`ict-cms/`, with its own server, port, configuration file, styles and assets.

```
ICT/server.js         ->  :3000   public site
ICT/ict-cms/server.js ->  :4000   CMS
```

Neither one requires the other. Start the CMS and the site keeps running;
stop the CMS and the site keeps running. There is no `/cms` route on the
public site at all — it answers `404`. What joins them is the database: the
site reads content and writes requests, the CMS edits that content and
answers those requests.

**Sign in** at `http://localhost:4000`. Every account belongs to a unit, and
that unit decides what the person sees: a Portal officer lands on the Portal
queue and cannot reach any other unit's requests, while an administrator sees
every unit and manages the staff accounts. The rule is enforced in the API,
not in the browser, so a hand-written request fares no better than a click.

Accounts are created by an admin under **Staff**. The first one, made on first
start from `CMS_ADMIN_EMAIL` and `CMS_ADMIN_PASSWORD` (or a generated password
printed once), is an administrator. Passwords are scrypt hashes. Sessions are
32-byte tokens in an `HttpOnly`, `SameSite=Strict` cookie that slides for
twelve hours. Eight failed attempts from one address lock that address out for
fifteen minutes.

**Two things live in it.**

1. **Content** — every edit the public site actually reads.
2. **Requests** — everything visitors submit, in one queue.

#### Content

Each block has a key, a plain-language label and a hint. Editing one writes to
the database, and the public site picks it up on its next request.

| Group | What it controls |
|-------|------------------|
| Site-wide | contact email, address line, footer tagline and credit |
| Home page | hero eyebrow, headline, intro and footnote; units heading and intro |
| Training page | training heading; the fee caption is generated from course fees |

Line breaks typed into a block are kept as `<br>`. Values are HTML-escaped, so
a stray `<` in a headline cannot break the page.

**Units and Training** are edited as small forms: the nine unit cards (name and
tagline) and the two courses (name, fee in naira, duration). Changing a course
fee rewrites the payment caption on the training page by itself.

The home page keeps its original wording in `index.html`. If the database is
off or unreachable, that wording is what visitors get — the page never renders
empty or half-substituted.

#### Requests

Portal tickets, meeting bookings and the website/webometrics/customer/training/
networking/hardware/software unit requests all land here with a desk label, a
status (`new`, `in-progress`, `closed`), the person's name and contact, and
every field their form collected.

Opening one shows those fields with readable labels, plus **history**: every
status change and note, with who did it and when. Staff set a status and write
an internal note — a note is for colleagues, never sent to the visitor.

Filters are two dropdowns: desk and status. The Overview tab counts them by
status and by desk, and says whether the database is answering.

#### Files

```
ict-cms/
├── server.js      HTTP, pages, assets, security headers, startup
├── api.js         every /api route, and the only code that writes
├── db.js          the only file that talks to the database
├── auth.js        passwords, sessions, lockout
├── index.html     the app shell
├── style.css      its own design, unrelated to the public site's
├── app.js         the client: all views and interactions
└── .env           database, port, first account
```

#### How the data is arranged

The CMS and the site share one Supabase project, but keep to themselves inside
it. Real tables live in a private schema, `ict`:

```
ict.content_blocks    editable text, by key
ict.units             the nine units
ict.services          services offered (present, not yet on the site)
ict.training_courses  courses and fees (fees stored in kobo)
ict.requests          one row per visitor request, with a JSON payload
ict.request_events    the history for each request
ict.cms_users         editor accounts (scrypt hashes)
```

The REST API cannot see a private schema, so `public.ict_*` **views** sit in
front of each table. They are granted to `service_role` only; `anon` and
`authenticated` are revoked, so a key in a browser cannot read a row. Only the
servers hold the service key, and the CMS's browser code talks to its own
server — never to Supabase.

Nothing in `public` outside those `ict_*` views was created or modified.

#### If the database is off

Both applications still run. The site serves the text in `index.html` and
writes submissions to `data/submissions/` as it did originally. The CMS says
the database is not answering rather than offering a password box that cannot
work. Each prints its own state in its own startup banner.

### How `server.js` is organised

The file is one unit of deployment, divided into nine labelled sections:

| Section | Contents |
|---------|----------|
| 1. Configuration | `.env` loading, settings, defaults |
| 2. HTTP helpers | JSON responses, body reading with limits, security headers, safe URL decoding, origin checks |
| 3. Validation | Option lists and one schema per request type |
| 4. Messages | Email subject, plain-text body and HTML body builders |
| 5. Delivery | Resend email, or the local JSONL store |
| 6. Rate limiting | Per-IP protection for the public forms and portal lookups |
| 7. Portal service desk | Student records and name matching, issue catalogue, payment adapters, ticket and receipt stores, meeting bookings, Zoom room reservations, and the writes that go to the database |
| 8. Static files | Allow-list serving of website files and the 404 page |
| 9. Router and startup | Request handling, logging, graceful shutdown |

### Request lifecycle

```
POST /api/service-requests
  → method check (405 for GET)
  → origin check (403 for cross-site)
  → rate limit (429 + Retry-After)
  → read JSON body, max 64 KB (413 if larger, 400 if malformed)
  → normalise legacy field names
  → validate against the schema (400 + human-readable error)
  → build the message (subject + text + escaped HTML)
  → deliver: Resend email, or append to data/submissions/YYYY-MM.ndjson
  → 200 { message, channel, reference }
```

---

## Security

- **Only website files are served.** `server.js`, `.env`, `.git/`, `data/`,
  `README.md`, `image.png` and `webapp_idea.md` are not reachable from the
  browser. Only an explicit allow-list (`index.html`, `styles.css`, `app.js`
  and an optional `assets/` folder) is public — everything else returns 404.
- **Secrets stay server-side.** Nothing is injected into the HTML.
- Request bodies are size-limited (64 KB) and strictly parsed as JSON.
- Submissions are rate limited per IP (12 per 10 minutes by default).
- Cross-site submissions are rejected; same-origin requests behind a reverse
  proxy are accepted via `X-Forwarded-Host`.
- All user input is HTML-escaped before it enters a notification email, which
  is sent with both a plain-text and an HTML part.
- The favicon is declared **twice**: first as an inline `data:` SVG and then as
  `assets/favicon.svg`. The inline copy is what shows in a sandboxed preview
  pane, which has no network access at all; the file copy serves the normal
  site and the `apple-touch-icon` PNG covers phones and pinned tabs.
- Security headers: CSP, `X-Content-Type-Options`, `Referrer-Policy`,
  `Permissions-Policy`, `Cross-Origin-Opener-Policy`. The page is frameable so a
  hosting preview can show it; `ALLOW_IFRAME=0` restores `X-Frame-Options: DENY`
  and `frame-ancestors 'none'` for a standalone deployment.
- **Dashboards work inside a preview pane.** A sandboxed iframe has an opaque
  origin, where the browser drops the session cookie and refuses `same-origin`
  fetches. Sign-in therefore also returns an opaque token, kept in memory and
  sent as `X-Desk-Session` (or `?token=` for the event stream); the cookie stays
  the primary proof everywhere else. The token is random, per-session, and dies
  with the session or on sign-out.
- Malformed URLs and path-traversal attempts return `400`/`404` instead of
  crashing the process.

---

## Open the page the right way (and what happens if you don’t)

The API and the pages live in the same Node process, so the simplest setup is:

```bash
node server.js          # then open http://localhost:3000
```

If you instead open `index.html` **straight from disk** (`file://…`) or through
a **static-only dev server** such as VS Code Live Server (`:5500`) or
`python -m http.server`, the HTML loads but `"/api/..."` no longer points at
Node. That is the classic “works locally, fails in the browser” trap: the page
is on port 5500, the API is on 3000, and nothing bridges them.

The code handles every case by itself:

1. On load, `app.js` asks its own origin for `/api/health`. If our server
   answers (`service: "ict-innovation-center"`), relative URLs are used.
2. A `file://` page has no server to talk to — it has no origin, so it could
   never hold a cookie session. The page says so plainly and asks you to run
   `node server.js`; it never invents data.
3. Any other port (Live Server, `python -m http.server`) switches to
   `http://<same hostname>:3000` and logs
   `[ICT] API not served from this origin; using …` in the console.
3. `server.js` allows **loopback origins on any port** (and `file://`, which
   arrives as `Origin: null`) **only while `NODE_ENV` is not production**, and
   answers the CORS preflight. In production the old strict same-origin rule
   stands: a cross-site POST still returns `403`, and the CMS cookie is
   `SameSite=Strict` either way.

So every way of opening the page reaches the server. Serving it from
`node server.js` is the only supported route: it is the only origin where the
CMS and the live site run against real stored data. If neither
the page's own origin nor `:3000` answers, the site says it could not reach its
server and stops — it does not switch itself into a fake mode.

## Troubleshooting

**“The website could not reach its server.”** The page loaded, but the API call
found nothing listening. Start the server (`node server.js`) and try again —
this is also what appears when a hosting proxy answers with its own error page
because the app process stopped. The portal shows this message instead of a
generic failure on purpose: it names the actual cause.

The page already handles this without a reload: a single dropped response is
retried quietly after 1.2 s, and if the server is really down the message comes
with a **Try again** button that repeats the failed lookup. An
`uncaughtException` handler also keeps the process alive through stray errors
so one bad request cannot take the site down mid-demonstration.

**“That name does not correspond with the name attached to this registration
number.”** The registration number exists but the typed name did not match the
record. This is deliberate — the server never reveals the name on file, so a
stranger cannot harvest student names by guessing registration numbers. Check
spelling, or use the Sample student records panel on the portal page.

**Stale data while testing.** Everything a submission or ticket writes lives in
`data/` (git-ignored). Delete that folder to start from zero.

---

## Deployment

Any Node host works (Railway, Render, Fly.io, a university VM behind nginx, …).

1. Set `NODE_ENV=production` and the environment variables above.
2. Start with `node server.js` (or keep it alive with `systemd`/`pm2`).
3. Point the reverse proxy at the server's port and keep TLS termination at the
   proxy. The server already trusts `X-Forwarded-Host` for origin checks.
4. Verify `GET /api/health` returns `{"status":"ok"}` and send one test request
   from the live site.

---

## Fixes and upgrades in this revision

The design, the nine units, the copy and the five-at-a-time unit grid are
unchanged. Everything below fixes defects or strengthens the existing system.

### Critical defects fixed

| # | Defect | Fix |
|---|--------|-----|
| 1 | **One malformed URL crashed the server.** `decodeURIComponent()` was called on the request path outside any try/catch, so `/%E0%A4%A` threw `URIError` and killed the Node process. | `safeDecodePathname()` returns `null` on bad encoding and the router answers `400`; the whole handler is wrapped in try/catch. |
| 2 | **`.env` was downloadable**, exposing `RESEND_API_KEY` — along with `server.js`, `.git/config` and other internal files. | Static serving uses an allow-list, so anything not part of the website answers 404. Path traversal is blocked in the same function. |
| 3 | **Every student-portal request failed.** The form posted `name="Email"` while the server expected `email`, *and* the dropdown offered six options that did not overlap the server's seven allowed values. | Field renamed (with a backwards-compatible alias for `Email`); the portal issue list is now the union of both lists; both sides share one source of truth. |
| 4 | **The Training form collected data and discarded it.** The submit handler only scrolled to a notice, and the Pay button was disabled, so the page had no working control at all. | Training registration is a real request type: validated on both sides, delivered like every other unit, with the fee stated and a note that payment is arranged by the Training Unit. |
| 5 | **Unit grid overflowed on tablets and phones.** The wide-tile `grid-column` rules were never reset at smaller breakpoints because the override had lower CSS specificity. | Breakpoints rebuilt mobile-first; the wide tile only applies above 960px. Horizontal overflow is now 0px at 390px, 480px and 820px. |
| 6 | **No navigation on phones.** `.main-nav` was hidden below 680px with no replacement. | Menu button with `aria-expanded`/`aria-controls`, closes on Escape, outside click and resize. |
| 7 | **Accessibility defects.** A `<section>` sat outside `<main>`, `<label>` elements wrapped whole headlines, there was no skip link, page titles never changed, and "Back to top" was a dead anchor on every subpage. | Correct landmarks and heading order, labels wrap only their control, skip link added, `document.title` updates per view, "Back to top" is a real button. |
| 8 | **54 dead CSS rules** for components that no longer exist, plus a duplicated "skin" layer that re-declared every component. | Stylesheet consolidated into one system driven by CSS variables. |
| 9 | **`novalidate` defeated the JavaScript.** Forms had `novalidate` while the code called `reportValidity()`, so the browser never showed the visitor what was wrong. | `novalidate` removed; every form is validated by the browser, then by the server. |

### Portal desk defects found during testing

| # | Defect | Fix |
|---|--------|-----|
| 1 | **Bank-transfer tickets were rejected with `402 unpaid`.** A transfer can only be "settled" by uploading a receipt, but tickets are what carry receipts — a circular dependency that made the transfer route impossible to complete. | `paymentSatisfied()` accepts a transfer in `awaiting-transfer`/`receipt-submitted` when the ticket arrives with a receipt, and records `paymentStatus: "receipt-submitted"` for the desk to verify. |
| 2 | **The checkout button did nothing.** The page relied on an inline `<script>`, which the site's own Content-Security-Policy correctly blocks. | The checkout is a plain HTML form that posts the reference back; the handler answers with a `303` redirect to the portal for browsers and JSON for API clients. No inline script remains anywhere in `server.js`. |
| 3 | **Resolved tickets appeared twice on the desk.** Resolution appends a new copy of the record to the ticket log; the reader loaded both copies, and double resolution sent the student two emails. | The log is collapsed by ticket id on load (last write wins), and resolving an already-resolved ticket returns `409` instead of emailing again. |
| 4 | **The step indicator claimed a payment step that did not exist** for free issues, and skipped a number before an issue was chosen. | The Payment chip is only shown once a fee-bearing issue is selected; a single `[hidden]` rule guarantees the attribute beats component `display` rules. |

### Innovation Unit round

| # | Change | Detail |
|---|--------|--------|
| 1 | **Meeting booking is a real booking** | The Innovation page offers *Book a meeting with us* and the ID card. The form now opens with a month calendar and time slots (one-hour at the time; four-hour blocks since the round below). |
| 2 | **No double-booking** | A slot is unique per section + date + time. Taken slots are drawn as *Taken* and cannot be selected; the server re-checks on submit and answers `409 SLOT_TAKEN`, and the calendar reloads. Declining releases the slot. |
| 3 | **Two desks, two codes** *(since removed)* | Each code opened exactly one section. The whole desk was removed in the CMS round below, which replaced it with one signed-in queue. |
| 4 | **Accept or decline, then email** | The Innovation desk shows date, time frame, section and client. Accept or Decline drafts an editable email; sending saves the decision and emails the client. Payment is onsite, never on the site. |
| 5 | **Nothing is ever lost** | Bookings append to `data/meetings.ndjson` and replay on boot. The desk refetches over its cookie-protected endpoint and polls every 20 s as a safety net. |
| 6 | **Payment method glitch fixed** | The transfer panel and the card receipt are both cleared before a method opens, so exactly one method is visible whichever order you click — previously card → transfer left both on screen. |

### Nine unit dashboards round

| # | Change | Detail |
|---|--------|--------|
| 1 | **A dashboard per unit** | Portal, Innovation, Website, Webometrics, Customer Service, Training, Networking, Hardware, Software — nine tabs, nine codes, each refused (`403`) on every other unit's endpoints. |
| 2 | **Student email form** | `/?page=website` collects the record the Website officer needs, insists the address ends `@unn.edu.ng`, emails the unit and lands on the Website dashboard. |
| 3 | **Webometrics form** | `/?page=webometrics` for lecturers: create / recover / update a Google Scholar profile, ORCID, or a missing publication. Recovery needs the profile link. |
| 4 | **Four-hour meeting blocks** | 9am – 1pm or 10am – 2pm. The Zoom room is the shared resource, so a block taken once is taken for both sections. |
| 5 | **Accept reserves the Zoom room** | Accepting books the room and the block, records the reservation and shows it on the card. (Creating the actual Zoom meeting is the separate step added in the Zoom round below.) Decline frees it. |
| 6 | **`file://` no longer pretends** | Opening `index.html` from disk used to fall back to an in-browser demo. The demo layer is gone: a page with no server says it cannot reach one and asks you to run `node server.js`. |
| 7 | **Background refresh no longer loses work** | A half-written email survives the 20-second refresh on every dashboard, and the refresh holds off while one is open. |

### Zoom integration round

| # | Change | Detail |
|---|--------|--------|
| 1 | **"Put it on Zoom" after the email** | Accepting sends the confirmation; a second press creates the meeting on `ict.zoom1@unn.edu.ng`. The two are separate on purpose — creating a meeting is an action on the Center's account, not a side effect of replying. |
| 2 | **A real Zoom call, not a label** | The server holds a Server-to-Server OAuth token, calls `POST /users/{account}/meetings`, and stores the meeting ID, passcode, join link and host start link on the booking. |
| 3 | **The join link is only emailed if Zoom made it** | A failed call sends nothing, shows the reason on the card and keeps it after a refresh. Pressing the button twice never creates a second meeting. |
| 4 | **Honest when unconfigured** | Without credentials the card says the booking is held but not on Zoom, and the button is disabled rather than failing on press. |
| 5 | **Every failure named** | Bad credentials, missing scope, scheduling not allowed, unknown user, rate limit and an unreachable Zoom each produce a specific sentence with the fix. |

### CMS round (this revision)

| # | Change | Detail |
|---|--------|--------|
| 1 | **The staff desk is gone** | `/?page=staff`, its nine unit dashboards, the per-unit access codes and the SSE stream were deleted — server routes, front-end markup, styles and the footer link. `/?page=staff` now falls back to the home page, and `/api/staff/*` answers `404`. |
| 2 | **A CMS, as its own website** | `ict-cms/` is a second application with its own server, port (4000), settings and styles. It is not mounted on the public site: `/cms` answers `404` there, and stopping the CMS leaves the site untouched. |
| 3 | **A real database** | Content and requests live in Supabase, in a private `ict` schema behind `public.ict_*` views granted to `service_role` only. `anon` gets `401`. |
| 4 | **Content reaches the site** | The home page is rendered through the database values as it is served. The ETag covers the rendered bytes, so an edit is never masked by a cached 304. |
| 5 | **One write path** | Portal tickets, meeting bookings and all unit requests land in `ict.requests` with a desk label and a readable payload. The JSONL files remain the fallback when no database is configured. |
| 6 | **Editor accounts, not codes** | scrypt hashes, slip-free comparison, twelve-hour sliding sessions, `HttpOnly` + `SameSite=Strict` cookie, eight failures then a fifteen-minute lockout. |
| 7 | **Failures are stated, not hidden** | No database: the site serves `index.html` as written and the CMS says the database is down instead of showing a password box that cannot work. |

### Engineering upgrades

- **The site works before Resend is configured.** `EMAIL_MODE=auto` sends email
  when credentials exist and otherwise appends each submission to
  `data/submissions/`. The response and `/api/health` report which channel was
  used, so nothing is silently lost (previously a request simply returned 503).
- **Hardening.** 64 KB body limit, per-IP rate limiting with `Retry-After`,
  cross-site POST rejection, phone-format checks, HTML-escaped email templates
  with a plain-text alternative, and graceful shutdown on `SIGINT`/`SIGTERM`.
- **Front-end correctness.** A deterministic animation state machine
  (`idle → leaving → entering → settling`) replaces chained `setTimeout` calls;
  `prefers-reduced-motion` is honoured; double-clicks during a flip are blocked
  with `aria-busy`; the layout shift on successful submission is gone; and the
  last-page "next" arrow now disappears instead of staying clickable.
- **Navigation fixes.** The logo and "Back to home" return to the top of the
  homepage, while unit-level links jump to the services grid.

---

## Still to be supplied by the Center

These are business integrations, not code defects:

- **OPay merchant credentials** — until the Center supplies
  `OPAY_MERCHANT_ID`, `OPAY_PUBLIC_KEY` and `OPAY_PRIVATE_KEY`, the card option
  runs the demonstration checkout above. Set `PAYMENT_MODE=onsite` to remove
  the demo and point students at the counter instead.
- **Official bank account** — transfers currently point at a placeholder
  account (`1012345678`); set `PAYMENT_ACCOUNT_NUMBER` and friends to the real
  one before students are told to send money.
- **Student records export** — the lookup uses the 48-record sample roster
  until a JSON export from the university's records system is placed at
  `STUDENT_RECORDS_FILE`. The portal labels it as sample data throughout.
- **Payment for training** — fees are shown (₦25,000 Basic Computer; ₦35,000
  Coding) and registrations are captured, but no payment gateway is connected
  yet. The Training Unit confirms each place and shares payment details.
- **Verified Resend sender domain** — required before email delivery can be
  switched on in production. Add `RESEND_API_KEY` and set `RESEND_FROM_EMAIL`
  to an address on that domain.
- **Final contact details** — the public address is `ict@unn.edu.ng`; update if
  the Center publishes a different inbox or phone line. These are editable in
  the CMS under **Content → Site-wide**.
- **CMS editor accounts** — the first account is created from `.env`. Create
  further accounts the same way (set `CMS_ADMIN_EMAIL`/`CMS_ADMIN_PASSWORD`
  for the next person) or leave one shared account until accounts are assigned.
- **ID card link** — registration continues to the supplied
  `https://bit.ly/IDQR-UNN` page.

---

## License

Internal project of the ICT Innovation Center, University of Nigeria, Nsukka.
