# Tradetron P&L Dashboard

A local, read-only dashboard that shows P&L and positions for **several Tradetron accounts
on one screen**. It runs on your PC (no cloud, no database) and talks to Tradetron's
official **Developer API**.

- Today's total P&L across all accounts, with the month so far (P&L and ROI) beneath it
- P&L by account (bar chart)
- Both sections open and close with a click; each browser remembers what you opened or closed, per person
- **Month ROI** ("Dec ROI"): the month's P&L divided by capital, after Today P&L on every account tile, in the
  deployments table and in the headline. It is added up from the days this dashboard has saved (see
  [Saved positions](#saved-positions-and-the-offline-copy)), so a day it did not see is missing; hover the figure to see how many days it covers
- **Sort** the accounts (By account and All positions) by account order, today's P&L, month ROI or name
- **By account** view: one tile per account, collapsed at first (click a tile, or Expand all); inside, every deployment with status, open legs, capital, P&L and return; click a deployment to see its positions (symbol, side, qty, entry, LTP or exit, P&L, open or closed)
- **All positions** view: every leg, grouped by account, then strategy, then position. It starts folded: click an account to open it, then a strategy to see its positions
  (Expand all / Collapse all), click a column to sort the positions inside each strategy, and **Download Excel** saves
  what is shown as an .xlsx file (one row for each ENTRY and EXIT order, columns as wide as their longest text). **Open only** drops strategies with nothing open, and accounts left with none
- **India / US switch**: see only your Indian (₹) or US ($) strategies, each with its own totals and charts
- **All / Live Auto / Live Offline switch**: totals, charts and tables for one kind of strategy only (paper ones count only under All). The Notifications tab follows it too
- **Reports** (button in the top bar): daily, monthly, quarterly, yearly, custom-period and per-strategy reports with P&L, ROI, win
  rate, drawdown and charts, by strategy, account or deployment; download the table or the whole daily history as
  Excel (see [Reports](#reports))
- **Notifications** view: Tradetron's engine notifications (status changes, orders, errors) for every account, saved locally so they outlast Tradetron's 24-hour window, with download or save as CSV/JSON named after the strategy
- **Local API** so your own scripts can read notifications by account or deployment (see [Local API](#local-api-for-your-own-scripts))
- Live and paper deployments kept apart ("Include paper" switch), "Hide amounts" for screen sharing, light and dark themes
- Refreshes every 30s in market hours and every 15 min outside them, only while a page is open, staying inside Tradetron's API limits
- **Pause** in the header stops refreshing until you click **Resume** (a reload goes on too); **Refresh now** still fetches once. A page nobody uses pauses by itself (see `idlePauseMinutes`)

The keys this dashboard uses **cannot trade**: a Developer API key can only read. It cannot
place, change or exit orders, or start or stop strategies.

## Requirements

- Node.js 22.9 or newer (`node --version`). Nothing else: no `npm install` needed.

## 1. Create one read-only key per Tradetron account

Do this in **each** Tradetron account you want on the dashboard:

1. Log in to Tradetron and open **Creator Hub → Developer API**.
2. Create a key. Tick **"Your deployments, their status and open positions"** (`deployments:read`),
   **"Today's live P&L of your deployments"** (`pnl:read`) and **"Engine notifications on your deployments"**
   (`events:read`). If the login runs both India and US strategies, also tick the one for reading creator
   deployments (`creator:read`), see [India and US in one login](#india-and-us-in-one-login). Nothing else is needed.
3. Choose an expiry (30 days, 90 days or none). Optionally restrict it to your IP.
4. Copy the key (it starts with `ttk_`). Tradetron shows it only once.

Without `pnl:read` the dashboard still shows deployments and positions, but P&L and capital stay blank.
Without `events:read` the Notifications view says that key can't read notifications. A key's permissions can't
be changed later: make a new key instead.

A key only sees the deployments of the Tradetron login it was made in. If your Indian and US strategies run
under different logins, make a key in each and add both. You can tag an account with `"market": "India"` or `"market": "US"`; deployments are sorted into India or US by their currency
(₹ or $) anyway, so the tag only matters for accounts with no deployments yet.
Don't use the old signal `auth-token` here: that key is for sending signals into strategies and won't work.

### India and US in one login

Tradetron's own pages show one region at a time, the one the login is set to. With a key that has
`creator:read` the dashboard shows both at once, so there is no need to switch:

- **Status, capital and P&L** of every strategy the login created, in both regions, whatever it is set to.
- **Positions** (the legs) of both regions **while the login is set to India**. While it is set to US, Tradetron
  doesn't give out the positions of India strategies, and the dashboard says so. So leave the login set to India.

US positions are read from `tradetron.us`, Tradetron's US site, with the same key. Strategies made by someone
else, and keys without `creator:read`, only show for the region the login is set to.

## 2. Add your accounts

Copy the example file and edit it:

```powershell
Copy-Item accounts.example.json accounts.json
```

```json
{
  "accounts": [
    { "name": "Personal", "apiKey": "ttk_..." },
    { "name": "Family",   "apiKeyEnv": "TT_KEY_FAMILY" },
    { "name": "HUF",      "apiKey": "ttk_...", "enabled": false }
  ]
}
```

- `apiKey`: the key itself, or
- `apiKeyEnv`: the name of an environment variable that holds it. You can put those in a `.env` file (copy `.env.example`), which `npm start` reads.
- `enabled: false` skips an account without deleting it.
- `accountOrder`: where the account is listed in the app (cards, charts, filters, the Strategies table),
  smallest first. Accounts without one come after the numbered ones, in the order they are in the file.
  It is named so that it stays the first key when a JSON formatter sorts keys alphabetically. The shorter
  `order` also works.
- `id`: a fixed id for the account, used for its saved notifications (`data/notifications/<id>/`) and in the
  local API. Without it the id is made from the name, so **renaming an account changes its id** and the
  notifications saved under the old name stop showing. Set an `id` once and you can rename freely.
  Letters, digits, `-` and `_` only.

- `username`: whose account it is, when several people use one dashboard. See
  [Several people, one dashboard](#several-people-one-dashboard-sign-in).

```json
{ "accountOrder": 1, "apiKey": "ttk_...", "id": "acme-cc-ten", "name": "Acme CC Ten", "username": "alex" }
```

`accounts.json`, `passwords.json`, `.env`, `.cache/` and `probe-output/` are in `.gitignore`. Keep them out of any repo you share.

Check the keys work before starting: click **Check keys** in the launcher, or run `npm run check`.
It says per account whether the key works and has P&L access, and prints no keys and no P&L.

### New account added: next steps

Saving `accounts.json` is not enough. The dashboard on this PC reads it only when it starts, and the
website never sees it: the website uses a copy kept in Vercel's `TT_ACCOUNTS_JSON` setting. Pushing to
GitHub doesn't update it either, because `accounts.json` is never committed.

**1. Add the account.** Make a key in the new Tradetron login (section 1), then add one more entry inside
`"accounts": [ ... ]`, with a comma after the previous one:

```json
{ "accountOrder": 27, "apiKey": "ttk_...", "id": "old-account", "name": "Old account", "username": "alex" },
{ "accountOrder": 28, "apiKey": "ttk_...", "id": "new-account", "name": "New account", "username": "alex" }
```

- `accountOrder`: the next free number.
- `id`: not used by any other account. Don't change it later.
- `username`: whose page shows it. If other accounts have one and this one doesn't, nobody sees it.

**2. Check the key.** Click **Check keys** in the launcher, or run this. It takes about 15 seconds per account.

```powershell
npm run check --prefix "C:\MyGithub\Tradetron Dashboard"
```

The new account should say "key works", "P&L access OK" and "notifications OK".

**3. Update this PC.** Click **Build and restart** in the launcher, or run `start-dashboard.bat` and choose **1**.

**4. Update the website** (only if you use [Vercel](#running-it-on-the-internet-vercel)):

1. Copy the whole file to the clipboard, in a form that pastes safely: click **Copy for Vercel** in the launcher, or run
   `start-dashboard.bat` and choose **4**. It copies and also shows the text, and offers `passwords.json` next.
   Or by hand:

   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\MyGithub\Tradetron Dashboard\accounts.json")) | Set-Clipboard
   ```

2. Sign in to vercel.com with the login that owns this project (it is written in `notes.local.md`).
3. Open the project, then **Settings → Environment Variables**.
4. Edit `TT_ACCOUNTS_JSON`: replace the whole value with what you copied, and **Save**. The old value
   may be hidden; that is normal.
5. Open **Deployments**, then **⋯ → Redeploy** on the latest one. Without this, the website keeps the old list.

**5. Look at the page.** Open `/u/<username>/` on the website and find the new account.

**Which settings to update**

| What changed | This PC | Vercel setting to replace, then Redeploy |
|---|---|---|
| Account added, removed or renamed, or a new key | Build and restart | `TT_ACCOUNTS_JSON` |
| Account for a **new** username | Set their password (`start-dashboard.bat`, option 3), then Build and restart | `TT_ACCOUNTS_JSON` and `TT_PASSWORDS_JSON` |
| Password changed | Nothing more, it works right away | `TT_PASSWORDS_JSON` |
| Code changed | Build and restart | None: push to GitHub and Vercel deploys it |

To copy `passwords.json`, run the same line as in step 4 with that file name.

**If the new account doesn't show**

- On the website only: `TT_ACCOUNTS_JSON` wasn't replaced, or the project wasn't redeployed afterwards.
- On this PC only: the dashboard wasn't restarted.
- On both: check the `username`, and that the entry doesn't say `"enabled": false`.
- "The TT_ACCOUNTS_JSON setting is not valid JSON": only part of it was pasted. Copy and paste it again.
- Never paste keys into GitHub, a chat or an email. They can't trade, but they show that account's P&L.

## 3. Run it

**Easiest: double-click `bat-launcher.hta`.** It opens a small launcher window with:

- **Start dashboard** (your accounts) or **Start demo** (made-up data). The browser opens when the server is ready.
- **Build and restart**, for after you update the code: it checks that every script parses first and only then stops the
  running dashboard (whoever started it) and starts the latest version, in the same live or demo mode. If the
  check fails, the running dashboard keeps going and the launcher shows what failed.
- **Stop**, and a status light showing whether the dashboard is running, how many accounts it sees and whether any need attention
- **Edit accounts.json** (creates it from the example the first time and opens it in Notepad), **Open folder**, and **Desktop shortcut**, which puts a "Tradetron Dashboard" shortcut to the launcher on your desktop
- **Run probe** for a chosen account (see troubleshooting below)
- The last lines of the server log (`.cache\server.log`)

The server keeps running in the background after you close the launcher, unless you tick
"Stop the dashboard when this window closes". Reopen the launcher any time to see its status or stop it.
While no page is open it fetches nothing from Tradetron (see `refreshWhenClosed` under Settings).

If your PC blocks `.hta` files, or after updating the code, double-click **`start-dashboard.bat`**. It asks:

- **1 Build and restart**: checks the scripts parse, stops the dashboard that is already running
  (one started by the launcher too) and starts the latest version. If the check fails, nothing is stopped.
- **2 Just start**: starts the dashboard, or opens it in the browser if it is already running.

`start-dashboard.bat restart` and `start-dashboard.bat start` skip the question; add `demo` for demo data. It runs
the server in a console window and opens the browser; close that window to stop.

From a terminal:

```powershell
npm start
```

Open http://127.0.0.1:4300. The server only listens on this computer (127.0.0.1), and your keys never reach the browser.

To look around first with made-up accounts and prices:

```powershell
npm run demo
```

## Settings (all optional, in accounts.json)

| Setting | Default | What it does |
|---|---|---|
| `refreshSeconds` | `30` | How often each account refreshes while the market is open. An account with many strategies may take longer: each key gets 11 calls a minute (`callsPerMinute`) |
| `offHoursRefreshSeconds` | `900` | The same while the market is closed (15 minutes). It goes by the market of the account's strategies: one with India and US strategies is fast while either is open, but positions of the closed market are then still read only this often, unless their P&L moves. A long wait ends when the market opens, and **Refresh now** works any time. Holidays count as open days |
| `refreshWhenClosed` | `false` | `false`: an account refreshes only while its page is open in a browser (see `idlePauseMinutes`) or a script asks the local API. With sign-in on, only the accounts of the person whose page is open. `true`: refresh all the time the dashboard runs. On Vercel it is always `false` |
| `localNoAuth` | `false` | Only with sign-in on. `true` lets programs on this PC call `/api/...` without a username and password and see **every account** (see "Several people", below). Must be `true` without quotes. Ignored on Vercel, Docker and `HOST=0.0.0.0` |
| `noPasswords` | `false` | Only with sign-in on (accounts have a `username`). `true`: no password is asked for, on this PC **and on Vercel**. Opening `/u/<username>/` shows that person's accounts; the address `/` alone still shows nothing. So **the username in the address is the only key**: anyone who knows or guesses it sees that person's P&L and can use their [broker logins](#broker-token-finvasia--shoonya), including to trade in that broker account, so use long usernames nobody can guess (for a public Vercel copy especially). Must be `true` without quotes |
| `listRefresh` | `"scheduled"` | When an account's list of strategies is read. The list also holds each strategy's status, capital and Today's P&L. `"scheduled"`: on start, 30 minutes before each of the account's markets opens, 2 hours after each opens, and when you press **Refresh accounts** (or an account's own **Refresh**), for example after deploying a strategy. In between, only the positions of its strategies are read and a strategy's P&L is **added up from its legs** (when Tradetron's answer holds all of them; otherwise the listed figure stays); its status and capital stay as last listed. `"always"`: with every refresh, as before. The demo always does |
| `listBeforeOpenMinutes` / `listAfterOpenMinutes` | `30` / `120` | The two moments of `"scheduled"` |
| `idlePauseMinutes` | `5` | An open page that nobody uses for this many minutes (no click, key, scroll, tap or mouse movement) stops refreshing and says so, to save API calls. Using it again refreshes it at once. `0`: never pause. No effect with `"refreshWhenClosed": true` |
| `marketHours` | Mon-Fri NSE 09:00-15:45 IST and NYSE 09:30-16:15 New York | A list of sessions: when each market is open. India or US is taken from the time zone. Widen an `end` (e.g. `"23:30"`) for MCX |
| `timezone` | this computer's | Where "today" starts for the history samples kept in `.cache/` |
| `closedDeploymentRefreshMinutes` | `15` | Deployments with no open positions only get their positions re-read this often |
| `notificationsRefreshSeconds` | `120` | How often notifications are read (at most every refresh, so every 15 min while the market is closed) |
| `dataDir` | `data` | Where notifications (`data/notifications/<account>/<YYYY-MM-DD>.jsonl`) and positions (`data/positions/<account>/<YYYY-MM-DD>.json`) are stored |
| `exportDir` | `exports` | Where **Save to exports folder** writes files |
| `callsPerMinute` | `11` | Calls per key per minute (Tradetron allows 12) |
| `dailyCallBudget` | `9000` | Calls per key per day before polling stops (Tradetron allows 10,000) |
| `port` | `4300` | Local port |

### How the API limits are respected

Each key allows 12 calls a minute and 10,000 a day. The dashboard spaces calls about 5.5s apart per
key, counts calls per day (kept in `.cache/usage.json` across restarts), pauses when Tradetron answers
429, and backs off for 5 minutes on 401/403. One refresh costs two calls for the lists of deployments (one
without `creator:read`) plus one per deployment whose positions are due. With 10 deployments that have open positions, a full refresh takes
about a minute.

Give the dashboard its own keys. Another tool using the same key shares the same limits.

## Notifications

The **Notifications** tab lists Tradetron's engine notifications for the accounts in the selected market:
status changes (for example Live-Entered → Live-Tranching), orders and errors. Filter by account, strategy,
time and type, or type in the search box to filter messages.

### Entry, Exit, Repair and Tranching lines (Import website log)

Tradetron's Developer API only sends **status changes**. The log on tradetron.tech also shows the engine's
lines, such as `Repair Once (S1 R1) satisfied, taking position OPTIDX_SPX_10DEC2026_CE_7000, Qty -100`,
and the values each condition was checked with. The API has no way to read those, so copy them in:

1. On tradetron.tech, open the strategy's notifications.
2. Press **F12**, open **Network**, click the `notifications` request and open **Response**.
3. Select all (Ctrl+A), copy, and in the dashboard click **Import website log** (next to **Fetch now**).
   Pick the strategy, paste, and click **Import**. You can also save the Response as a `.json` file and choose it.

Imported lines are saved with the others and kept for good. Importing the same log again, or a longer one
that overlaps it, adds only what is new, and status changes the API already sent are not doubled. Each line
gets its **kind** (status, signal, order, repair, other), its **source** (the engine queue, such as
`LocalQueues-02`), and, where the message has them, the **condition** (`S1 R1`), **instrument** and **qty**.
Lines with condition values show their first line in the table; click it to see the values.

Status changes also get **from_status** / **to_status**, and **churn** = true when the change was undone within
2 seconds (the engine flips Live-Entered → Live-Tranching → Live-Entered around each order), as the website's
own churn flag does. Filter them out with `churn=false` in the local API.

Tradetron only keeps the last 24 hours, so while a page is open the dashboard reads them every 2 minutes and
saves every one in `data/notifications/`, one file per account per day. Opening the page also fetches what came
while it was closed, up to 24 hours back. Whatever it collected stays available after Tradetron drops it; if the
page stays closed for more than 24 hours, what came before those 24 hours is lost. To collect them all the time,
set `"refreshWhenClosed": true`.
Run one copy of the dashboard at a time, or two copies will both save the same notifications.

To export, pick the filters, then:

- **Download…** asks where to save the file (Chrome and Edge). The suggested name is
  **Account_Strategy_from_to**, with times in this PC's time zone, e.g.
  `AcmeCC10_Sample SPX 0DTE ITM2 Buying V11_20261209-1458_20261210-1458.csv`. With no account or
  strategy picked those parts read `All accounts` / `All strategies`; for "Everything saved" the times are the
  first and last notification. You can change the name in the **File name** box first.
- **Save to exports folder** writes the same file to `exports/` in this folder, adding " (2)" rather than
  overwriting an earlier export.
- **Export all** (next to **Fetch now**) saves one file per strategy in a single click, each named
  Account_Strategy_from_to, into a new folder such as `exports/All US accounts_20261209-1500_20261210-1500/`.
  It covers every strategy of the selected account (or of every account in the selected market) for the chosen
  time range and type, in the chosen format.
- **Open exports folder** opens `exports/` in Explorer, with the file or folder you saved last selected.
- **Copy API link** copies the local API address for the current filters, for use in a script.

A deployment's positions panel also has a **Notifications** button that opens this view for that strategy.

## Several people, one dashboard (sign-in)

To keep two people's accounts apart (for example yours and your spouse's), give every account a
`"username"` in `accounts.json`:

```json
{ "accountOrder": 1, "apiKey": "ttk_...", "id": "acme-cc-ten", "name": "Acme CC Ten", "username": "alex" },
{ "accountOrder": 2, "apiKey": "ttk_...", "id": "her-account", "name": "Her account", "username": "sam" },
{ "accountOrder": 3, "apiKey": "ttk_...", "id": "joint", "name": "Joint account", "username": ["alex", "sam"] }
```

As soon as one account has a username, sign-in is on:

- Each person has their own page: `http://localhost:4300/u/alex/` and `http://localhost:4300/u/sam/`.
  The address says whose page it is, so signing in asks only for the password.
- There is no page at `http://localhost:4300/` any more (it says Not found), and nothing the dashboard
  serves names the people using it. So the launchers don't open the browser by themselves: each person
  opens (or bookmarks) their own page. The launcher window and the server window list the pages,
  read from `accounts.json` on this PC.
- A page shows only the accounts with that username: cards, charts, Strategies,
  Notifications, imports and exports. A list such as `["alex", "sam"]` shares an account.
- An account **without** a username is shown to nobody (the console and the launcher's warnings say so).
- Usernames: letters, digits, `-` and `_`, up to 32. Case doesn't matter.

**Set each password** (once per person, and again to change one): run `start-dashboard.bat` and choose
**3 (Set a password)**, or `node scripts/set-password.js alex`. You type the password there; it is never
shown. It works right away, also while the dashboard runs, and ends that person's earlier sign-ins.
At least 6 characters. Forgot it? Set a new one the same way.

Signing in:

- Tick **Stay signed in on this computer for 30 days**, or the sign-in ends when the browser closes
  (12 hours at most). **Sign out** is at the top right of the dashboard.
- Both people can be signed in at the same time in one browser: each page has its own sign-in cookie.
- 5 wrong passwords in a row lock that username for a minute.

What it protects, and what it doesn't: the password keeps one person's page and local API calls from
the other person. Anyone who can open this folder on the PC can still read `accounts.json` (your API
keys) and the files in `data/` and `exports/`. To keep those apart too, run the dashboard from a folder
only you can open, or from your own Windows account.

Stored on disk: `passwords.json` (next to `accounts.json`) holds only a scrypt hash per username, never the
password; `data/sessions.json` holds hashes of the sign-in cookies. Exports go to `exports/<username>/`.

Scripts and the local API then need your username and password (HTTP Basic), and see only your accounts:

```powershell
curl.exe -u alex "http://localhost:4300/api/accounts"
python examples/notifications_client.py --user alex --accounts
```

The Python client takes the password from the `TT_DASH_PASSWORD` environment variable, or asks for it.
The API docs open on this PC without signing in, at `http://localhost:4300/docs/` (or `/u/<username>/docs/`,
where the calls use your page's sign-in). The docs and `/api/openapi.json` name nobody; to try a call from
`/docs/`, click **Authorize** and enter your username and password. The calls themselves need them, unless
you turn on `localNoAuth`:

**Local API without a password (`localNoAuth`).** For scripts and the Swagger page on this PC, add
`"localNoAuth": true` to `accounts.json` (and restart). Then:

- A call to `/api/...` with **no** username and password answers for **every account**, from this PC only,
  and exports go to `exports/` itself. The console says `localNoAuth is ON` when it starts.
- Calls that do send a username and password work as before: they see only that person's accounts, and a
  wrong password is still refused.
- The pages under `/u/<username>/`, and their API calls, still need sign-in. There is still no page at `/`.
- It does nothing on a server: Vercel, Docker and `HOST=0.0.0.0` ignore it (the console says so).
- Like every call, these refresh the accounts they read (within the API limits), so a script that reads
  everything wakes every account.

Mind what it means: any program running on this PC, and any person who can use it, can then read every
account's P&L, positions and notifications without a password. Leave it off if the other person uses this
PC too, and don't point a tunnel (ngrok and the like) at the dashboard while it is on.

To try it with made-up data: `npm run demo -- --users`. The demo accounts belong to `alex` and `sam`,
whose demo password is `demo-password`.

## Reports

The **Reports** button in the top bar opens, in place of the dashboard (**← Dashboard** leads back), reports worked out from a small daily ledger the dashboard keeps on this PC:

```
data/ledger/<account id>.json     each day's P&L and capital of every strategy, kept for good
data/positions/<account id>/      each day in full, positions included
```

The ledger is filled from the saved positions, so the days already saved are in it from the first start.
Back up the `data` folder to keep your history: Tradetron's API gives no daily P&L of past days, so a day the
dashboard did not save cannot be fetched later, and the reports start at the first saved day.

So that no day is missed, the dashboard running on this PC reads every account once, 20 minutes after its
market closes, even with no page open. The PC has to be on then (for US strategies that is the middle of the
night in India). Turn it off with `"endOfDayRead": false` in `accounts.json`.

The reports follow the India / US, Live Auto / Live Offline and Include paper switches, and the filter box.
A day counts as in the month's P&L: a trading day, and not one that only repeats the day before. ROI and
drawdown are against the capital on the last day of the period.

**Earlier days.** **Import history** adds daily P&L from before the dashboard saved any. Paste the cells from your
sheet, or choose a CSV file, then **Check** and **Import**. The first row names the columns:

```csv
Date,Account,Strategy,P&L,Capital
02-11-2026,Personal,Nifty Basket,1250,200000
```

`Date`, `P&L` and `Strategy` (or `Deployment ID`) are needed; `Account`, `Capital` and `Currency` are used if
there. Dates are read day first (02-11-2026 is 2 November) unless some date can only be month first. A strategy
you no longer run is kept under its name. A day the dashboard read itself is never replaced; importing a day
again corrects it, and **Remove all imported days** takes them out.

On Vercel there is no lasting disk, so the reports there cover only what the running instance has seen, and
there is no import.

## Broker token (Finvasia / Shoonya)

NSE needs a new broker token every day. The **Broker Token** tab keeps, for each broker login, the
Tradetron login address (`https://finvasiav4.broker.tradetron.tech/auth/<number>`), the broker user ID, password
and the authenticator **secret key**. **Show code** checks the secret against your authenticator app;
**Generate token now** signs in and sends the token to Tradetron.

**Where they are saved.** With Supabase set up (`supabase.local.json`, see below), the logins are one
AES-encrypted row in the dashboard's Supabase table, locked with `broker-key.local` (made on first use). Without it
they are plain text in `broker-logins.local.json`. Both files are ignored by Git. Keep a copy of `broker-key.local`:
without it the logins have to be typed again.

**Automatically every day.** Each login has a run time in the tab (IST, 8:30 AM unless changed; empty turns it
off). `.github/workflows/broker-token.yml` checks every 15 minutes and signs in the logins whose time has come.
GitHub often starts scheduled runs late, so set the time well before you need the token; more than 4 hours late,
the day is skipped. In a private repository these checks use up the free Actions minutes. One-time setup, under the
repository's Settings → Secrets and variables → Actions: `SUPABASE_URL`,
`SUPABASE_SECRET_KEY` and `TT_BROKER_KEY` (the text of `broker-key.local`). After that, a login added or changed in
the tab is picked up by itself. The workflow only runs from the default branch, so push it first; **Run workflow**
on the Actions page tries it at once. A failed login fails the run, and GitHub emails you. Nothing is retried, so a
wrong password can't lock the account. In a public repository GitHub switches schedules off after 60 days without
a commit.

**On the website (Vercel).** Add `TT_BROKER_KEY` (the text of `broker-key.local`), `SUPABASE_URL` and
`SUPABASE_SECRET_KEY` to the project's Environment Variables, then redeploy. With `noPasswords`, the tab there asks for no password, so **anyone who has your page address can
use your broker logins**: read the user ID and authenticator code, sign in, or change the login address and so
trade in your broker account. Without `noPasswords` it asks for a
password, so the person needs one in `TT_PASSWORDS_JSON`.

The sign-in uses the requests of Shoonya's own login page, not a published API, so a change there can break it.

## Running it on the internet (Vercel)

The dashboard can also run on [Vercel](https://vercel.com), so each of you can open your page from a
phone or any computer, even while this PC is off. The free Hobby plan (for personal use) is enough.

**How it differs from the PC version.** Vercel runs code only while it answers a page, so:

- An open page is what refreshes its accounts, as here, but `refreshWhenClosed` has no effect: while
  nobody looks, nothing is fetched and no API calls are used.
- There is no lasting disk. Notifications come back from Tradetron, which keeps the last 24 hours;
  older ones collected on this PC stay in `data/` here. Saved positions (and so the month's ROI) are kept
  in `/tmp` only: they last as long as the instance does, and after a restart the month starts over from the
  days seen since.
- Export to a folder is hidden; Download works as usual.
- The API docs (Swagger) page is only on this PC: on Vercel `/u/<username>/docs/` says Not found.

**Safety.** The page is on the internet, so:

- Every account needs a `"username"` and every person a password. Without usernames the page stays
  closed rather than show your accounts to anyone. The plain address says Not found.
- Use long passwords (12 characters or more). Wrong guesses lock that username, for longer each time.
- Only HTTPS; the sign-in cookie is signed, marked Secure and never sent over plain HTTP.
- Your API keys and password hashes live in Vercel's settings, never in the GitHub repo
  (`accounts.json`, `passwords.json` and `data/` are in `.gitignore`).

**1. On this PC, set the passwords** (`start-dashboard.bat`, option 3).

**2. Create the project.** On vercel.com: Add New → Project → import this GitHub repository (the first
time, let Vercel see your GitHub repositories). Leave Framework Preset as Other and the build settings
empty: `vercel.json` sets them.

**3. Add the settings, before you click Deploy.** Open Environment Variables and add three. For the
first two, run one line below in PowerShell: it copies the file to the clipboard (as base64, which
pastes safely) without showing it. Paste it as the value, then run the next line.

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\MyGithub\Tradetron Dashboard\accounts.json")) | Set-Clipboard
```

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\MyGithub\Tradetron Dashboard\passwords.json")) | Set-Clipboard
```

| Name | Value |
|---|---|
| `TT_ACCOUNTS_JSON` | the first clipboard (accounts.json, with the API keys) |
| `TT_PASSWORDS_JSON` | the second clipboard (passwords.json) |
| `TT_TIMEZONE` | your time zone, for example `America/New_York` (Vercel does not allow `TZ`) |

Mark the first two as Sensitive if Vercel offers it.

**4. Deploy.** Vercel gives the project an address such as `https://your-project.vercel.app`. Each
person's page is that address plus `/u/<username>/`.

**Later:**
- A new version: push to GitHub; Vercel deploys it.
- A new or changed account, or a changed password: follow
  [New account added: next steps](#new-account-added-next-steps). A new password signs that person out.
- The PC copy keeps polling all day on its own. If Tradetron's daily limit gets close (the dashboard
  warns), stop the PC copy.

To try the Vercel version on this PC with made-up data: `npm run demo:vercel`, then open
`http://localhost:4304/u/alex/` (password `demo-password`).

**Other hosts.** The `Dockerfile` runs the dashboard on any always-on host that runs containers,
polling all day and keeping history on a disk. It takes the same `TT_ACCOUNTS_JSON` and
`TT_PASSWORDS_JSON` settings, plus `TZ` and a disk mounted at `/data`.

## Showing your saved data on the website (Supabase)

The website has no lasting disk, so your PC copies its saved data to a Supabase database and the website reads it
from there. Sent: daily P&L, positions, orders, the list of strategies and when each account was last fetched.
**Never sent:** API keys, passwords, Tradetron sign-ins. Notifications are not sent either.

1. In Supabase, open the project's **Settings → API Keys** and copy its **secret** key.
2. On the PC, paste it into `supabase.local.json` in this folder (never committed):
   `{ "url": "https://<project>.supabase.co", "secretKey": "sb_secret_..." }`
3. In Vercel, add `SUPABASE_URL` and `SUPABASE_SECRET_KEY` (mark the key Sensitive), then redeploy.
4. Restart the dashboard on the PC. Press **Publish** in the top bar after fetching your accounts. It also publishes
   by itself shortly after each market closes, if the dashboard is running then.

The database table has row level security and no policies, so only the secret key can read it. The website reads
new data within about five minutes of a publish.

**Passwords:** while `accounts.json` has `"noPasswords": true`, the website does **not** show the published data,
because anyone who knows a username could read it. Turn passwords on (see *Several people, one dashboard*) and
update `TT_ACCOUNTS_JSON` and `TT_PASSWORDS_JSON`. To show it without passwords anyway, set the Vercel variable
`TT_PUBLISHED_WITHOUT_PASSWORDS` to `1`.

## Local API (for your own scripts)

While the dashboard runs, other programs on this PC can read the collected data. It answers on
`http://localhost:4300` (or your `port`) and only to requests from this machine. Answers use Tradetron's
envelope: `{"success": true, "data": …}` or `{"success": false, "error": "…"}`.

| Endpoint | What it returns |
|---|---|
| `GET /api/accounts` | Accounts with their ids, market and deployments (id, name, type, status, broker, currency, market) |
| `GET /api/notifications` | Saved notifications, newest first |
| `POST /api/notifications/save` | Writes an export file to `exports/` (body: `{"filters": {…}, "format": "csv", "filename": "…"}`) |
| `POST /api/notifications/export-all` | One file per strategy in a new folder under `exports/` (body: `{"filters": {"market": "US", "since": "24h"}, "format": "csv"}`); answers with the folder and file list |
| `POST /api/notifications/import` | Imports a log copied from tradetron.tech for one strategy (body: `{"deployment": "1000000101", "data": "<the pasted JSON text>"}`); answers with how many lines were added, already saved or skipped |
| `POST /api/exports/open` | Opens `exports/` in Explorer on this PC (body `{}`, or `{"path": "<a file inside exports>"}` to select it) |
| `GET /api/openapi.json` | The description of this API (OpenAPI 3), for Postman or code generators |
| `GET /docs` | Swagger page to read about and try every endpoint in the browser; open without sign-in (the calls it makes still need it) |
| `GET /api/status` | Is the dashboard running, is sign-in on, how many accounts need attention. No names or amounts, open to everyone |
| `POST /api/login`, `POST /api/logout` | With sign-in on, under `/u/<username>/`: sign in (`{"password": "…", "remember": true}`) or out. The page uses these |

With sign-in on, every other call needs your username and password (HTTP Basic, for example
`curl.exe -u alex …`) or your page's sign-in, and sees only your accounts.

`GET /api/notifications` parameters, all optional:

| Parameter | Example | Meaning |
|---|---|---|
| `account` | `acmecc16b` or `AcmeCC16b` | Account id or name; comma-separate several |
| `deployment` | `1000000102` or the exact strategy name | Deployment id(s) or name; enough on its own, no account needed |
| `strategy` | `spx 0dte` | Part of a strategy name |
| `since`, `until` | `2026-12-10`, `2026-12-10T09:15:00+05:30`, `6h`, `7d`, `today` | Time range; a plain date is local midnight (or end of day for `until`) |
| `hours` | `1` | Shortcut for the last N hours |
| `market` | `IN` or `US` | Only Indian or US strategies |
| `module`, `category`, `sub_category` | `sub_category=Status Change` | Notification type; comma-separate several |
| `kind` | `repair,signal` | `status`, `signal`, `order`, `repair` or `other` (the last four come from imported website logs) |
| `churn` | `false` | `false` hides status changes undone within 2 seconds; `true` shows only those |
| `q` | `rejected` | Text in the message, strategy or account name |
| `order` | `asc` | Oldest first (default `desc`) |
| `limit`, `offset` | `1000`, `0` | Paging (default limit 10,000) |
| `format` | `json`, `csv`, `jsonl` | Default `json` |
| `download` | `1` | Send as a file named Account_Strategy_from_to (`filename=` to override) |
| `refresh` | `1` | Ask Tradetron for anything new before answering (waits up to 45s) |

Each notification has `at` (UTC), `at_local` (this PC's time zone), `account_id`, `account_name`,
`deployment_id`, `deployment_name`, `market`, `module`, `category`, `sub_category` and `message`, then
`kind`, `source`, `condition`, `instrument`, `qty`, `from_status`, `to_status`, `churn` and `origin`
(`api` or `website`). CSV files have the columns in that order, so scripts that read the first eleven by
position keep working.
The JSON answer also has `total`, `truncated`, `default_filename` (Account_Strategy_from_to), `first_at` and
`last_at`, per-type counts in `facets`, and per-account collection status in `collection`. `GET /api/accounts`
also lists, per account, `seen_before`: deployments the dashboard saw earlier under the other region, which
Tradetron doesn't list while the account is set to this one (see
[India and US in one login](#india-and-us-in-one-login) for which ones it always lists). A deployment of the same market as the
current list that is no longer listed was deleted, and is left out from then on. One deleted while the account
is set to the other region stays listed until the account is set to its region again and refreshes.

```powershell
curl "http://localhost:4300/api/notifications?deployment=1000000102&hours=1"
curl -o notifications.csv "http://localhost:4300/api/notifications?account=AcmeCC16b&since=7d&format=csv"
```

In Python (pandas):

```python
import pandas as pd
df = pd.read_csv("http://localhost:4300/api/notifications?deployment=1000000102&since=7d&format=csv&order=asc",
                 parse_dates=["at"])
```

`examples/notifications_client.py` is a small client with no dependencies that you can copy into another repo:

```powershell
python examples/notifications_client.py --deployment 1000000102 --since 7d --csv
python examples/notifications_client.py --market US --since 24h --export-all
python examples/notifications_client.py --deployment 1000000101 --import website_log.json
python examples/notifications_client.py --deployment 1000000101 --since today --kind repair,signal --csv
```

## If something looks wrong

- **The account card shows "HTTP 401"**: the key is wrong, expired or revoked. Create a new one.
- **"HTTP 403"**: the key is missing `deployments:read`, or your IP isn't on the key's allowlist.
- **A deployment says "No positions were found in Tradetron's answer"** but it has positions: Tradetron's
  positions answer isn't publicly documented, so the dashboard recognises the usual field names. Run the probe
  and check what fields come back:

  ```powershell
  npm run probe -- "Personal"
  ```

  It makes 3-4 calls, prints the field names and types only (no values), and saves the full answers to
  `probe-output/`. The local API's `api/raw` call (see API docs) shows the same data in the browser.
  Field-name matching lives in `src/normalize.js`.

- **P&L numbers**: the deployment P&L is the `pnl` value Tradetron reports. The "Sum of legs" row adds up the
  leg P&L values Tradetron returns, and can differ slightly. Nothing is estimated: a missing value shows as "—".
- **Month ROI** is *not* a Tradetron number. Tradetron gives no per-day history, so the dashboard keeps the last
  P&L it saw for each strategy on each trading day and adds the days of the month up. Days when the dashboard was
  not running are missing, a day counts only on a weekday of the market's sessions, and a P&L that is exactly
  the same as the previous saved day's is taken as a holiday carry-over and left out. Treat it as a floor, not an
  exact figure: the tooltip says how many days it covers and since when.

## Live prices from your broker (this PC only)

Optional. Tradetron's `ltp` on each leg is what is shown by default. If you add a broker's market-data
details, open legs also show a **live price** (a green dot; hover for Tradetron's own LTP and bid/ask), and
the headline shows the underlyings (NIFTY, SPY, ...) the open options are on.

1. Copy `brokers.example.json` to `brokers.local.json` (it is in `.gitignore`; never commit it) and fill in:
   - **US, Tradier**: `token` (your Tradier access token). Real-time option quotes need a Tradier brokerage
     account; `"sandbox": true` uses the delayed sandbox instead.
   - **India, Kotak Neo**: `consumerKey`, plus either `baseUrlFrom` or `baseUrl`. Kotak allows only one live
     login per account, and a second one ends the first, so this dashboard **never logs in to Kotak**. It needs the
     address your logged-in trading app got from Kotak: `baseUrlFrom` is a local address (127.0.0.1 only) that tells it,
     read again every minute because a new login can change it. If you have no such app, type that address as `baseUrl`.
     The dashboard shows no India prices until that app has a live Kotak session.
2. Run `npm run probe:quotes` (or with option symbols: `npm run probe:quotes -- "NIFTY 29DEC26 24500 CE"`)
   to see what answers. It prints prices only.
3. Restart the dashboard. It says "Live prices from: ..." at start.

Read-only market data, no orders. Prices are read only while a page is open, at most every 10 seconds, for the
open legs on screen. If a broker doesn't answer or a symbol can't be matched, nothing is shown instead of a
wrong price, and the headline says the broker is not answering. Never used on Vercel.

**Status:** the Tradier part follows Tradier's documented quotes API. The Kotak part follows Kotak's SDK
documentation, which does not spell out every detail (login address, index tokens, scrip-master columns), so
check it with `npm run probe:quotes` before trusting it; the index tokens can be changed under `indexTokens`.

## Saved positions and the offline copy

Every refresh writes what Tradetron reported (strategies and all their positions) to
`data/positions/<account>/<YYYY-MM-DD>.json`, one file per account per trading day, dated in the market's own
time zone (India or New York). The files are plain JSON and stay on this PC (`data/` is in `.gitignore`).

- **When Tradetron sends nothing.** If a read gives no positions (the login is set to the other region, or there is no session) or fails, the positions read earlier the same day stay on screen, with a note, and are saved again as they were. As soon as an answer has positions, it replaces them. A new day starts empty: yesterday's are not shown as today's (pick the day in All positions to see them).
- The newest 3 days keep their positions; older days keep only the strategy's P&L and capital, which is
  all the month's ROI needs. The last 70 days are read when the dashboard starts.
- Days older than the newest 3 are also copied, with their positions, as compressed files to
  `data/positions-backup/<account>/<date>.json.gz`. This runs once a day and when the dashboard starts; the
  originals are never touched or deleted. To read one back, un-gzip it.
- **Time and entry price of a position, and its orders.** Tradetron's positions answer has only the instrument, quantity,
  P&L, LTP and open or closed: no order times or prices. So the dashboard works them out at every read and keeps them with
  the day's saved positions (`src/legtrace.js`): the average price of an open position is LTP -/+ P&L / quantity, the
  first read that finds it open is its ENTRY (more quantity later is another ENTRY, less is an EXIT), and the read that
  finds it closed is its EXIT, priced from the realised P&L. Prices are as exact as Tradetron's P&L and LTP; times are when
  *this dashboard* first read the change, so they can be late by a refresh or, for a position already open when the
  dashboard started, are that start. Such values are underlined with dots. A position with an entry and an exit has a caret:
  click it to see the ENTRY and EXIT lines with price, amount and net quantity. Positions opened before the dashboard
  first read them have no orders.
- **All positions has a date picker** (and arrows to step through the saved days). Pick a day to see the positions
  saved then, closed ones included: the last values the dashboard read that day. Tradetron lists no position of a past
  day, so this is the only copy. It reads the day files above (and the backup) and asks Tradetron for nothing; the
  rest of the page stays live, and **Back to live** returns. The same data: `GET /api/positions/dates` and
  `GET /api/positions?date=YYYY-MM-DD` (only the accounts of the person whose page it is).
- On start the dashboard shows the newest saved copy straight away, so a page is never empty while the first refresh runs.
- If Tradetron can't be reached (no internet, or the site is down), the account shows the last saved copy with a
  **Saved copy** mark, a banner says so, and the saved files are not overwritten. It tries again by itself and
  switches to live data as soon as Tradetron answers. An answer that is an error from Tradetron itself (an expired key, say) is
  shown as that error, not as an outage.
- Not saved: live index or option prices. Tradetron's `ltp` on each leg is what is shown.

## Project layout

```
bat-launcher.hta     launcher window: start/stop, open browser, edit accounts, probe
start-dashboard.bat  console launcher: 1 Build and restart, 2 Just start, 3 Set a password
server.js            starts the dashboard: loads accounts.json, the workers and the web server
src/http.js          the web server: page, local API, and the /u/<username>/ sign-in pages
src/auth.js          usernames, password hashes (scrypt), sign-ins
scripts/set-password.js  sets one person's password (start-dashboard.bat option 3)
api/index.js         the dashboard on Vercel (vercel.json sends every address to it)
scripts/vercel-demo.js  tries the Vercel version here with demo data (npm run demo:vercel)
Dockerfile           the dashboard on any always-on container host
src/tradetron.js     Developer API client (Bearer ttk_ key)
src/dashboard.js     one polling worker per account, scheduling, error handling
src/limiter.js       per-key rate limiter and daily budget
src/normalize.js     turns API answers into deployments and legs
src/history.js       today's P&L samples
src/positions.js     saved positions per day (data/positions), month P&L, the offline copy
src/notifications.js notification store (data/notifications), queries, CSV and file names
examples/            notifications_client.py for using the local API from another repo
src/demo.js          made-up data for npm run demo
public/              the dashboard page (plain HTML, CSS and JS)
scripts/running.js   used by start-dashboard.bat: is the dashboard running, stop the old copy
src/openapi.js       the description of the local API, served at /api/openapi.json
public/docs/         the Swagger page at /docs (Swagger UI 5.36.0, Apache-2.0, see LICENSE.txt there)
scripts/probe.js     dumps raw API answers for one account
```

## Order history and past P&L ("Connect")

The Developer API has no order history. For an account you choose, the dashboard can also read it through Tradetron's MCP server:

1. Add `"connect": true` to that account in `accounts.json` and restart.
2. Click **Connect account** and sign in (once per account, for all its strategies) with that account on Tradetron's page. Your password is never seen by the dashboard. The sign-in tab then signs itself out of Tradetron, so the next account can sign in. Connected accounts are tinted blue with a blue edge. (If Tradetron says you are "already authenticated as different user", open `https://auth.tradetron.tech/realms/tradetron-prod/protocol/openid-connect/logout`, sign out, and click **Connect** again.)

It then reads once: the orders of the last 24 hours and of earlier days (from Tradetron's reports export), and Tradetron's own daily P&L of past days, which replaces what the dashboard saved for them. Then it revokes and forgets the sign-in. **Orders made after that don't appear until you click Connect account again** (accounts fetched today are tinted blue and say so); P&L, status and positions Tradetron shares go on updating through the API key. A position's orders show once you open its row, and past days show under **All positions** when you pick the date; there they have no condition names, and a position still open at the end of a day has no P&L.

This works on your own PC only, never on a server such as Vercel. Only two reading tools and the export are called, but the sign-in could also create and edit strategies, so it is held only until the read has succeeded (if it fails it is retried, and **Disconnect** forgets it).

