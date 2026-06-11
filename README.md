# OllamaDash

A tiny, self-hosted dashboard that shows your [ollama.com](https://ollama.com)
cloud usage — **session and weekly limits** — for one or more accounts, all in a
single browser tab.

Ollama doesn't expose an API for this data, so OllamaDash signs in with your
browser cookie, fetches the server-rendered `ollama.com/settings` page, and parses
the usage meters out of the HTML. It's intentionally small: **no database server,
no build step, no frontend framework.**

```
┌─ OllamaDash ─────────────────────────────────────────────┐
│                                                           │
│  ┌─ Account A ──────────┐   ┌─ Account B ──────────┐      │
│  │ Session   ▇▇▁▁▁  31% │   │ Session   ▁▁▁▁▁   3% │      │
│  │ Weekly    ▇▇▇▇▆  81% │   │ Weekly    ▇▁▁▁▁   8% │      │
│  │ resets in 3 days     │   │ resets in 3 days     │      │
│  │ ╱╲__╱‾ weekly trend  │   │ _╱‾‾‾  weekly trend  │      │
│  └──────────────────────┘   └──────────────────────┘      │
│                                                           │
│  Last updated 10:42:05   [Refresh]  ☐ Auto  🔔 Alerts     │
└───────────────────────────────────────────────────────────┘
```

---

## Features

- 📊 **Multi-account** — one card per account, session + weekly meters side by side
- 🟢🟡🔴 **Color-coded bars** — green < 70%, amber 70–90%, red ≥ 90%
- ⏱️ **Reset countdowns** — "resets in 3 days" parsed straight from the page
- 🧩 **Per-model breakdown** — e.g. `gemma3:27b, 369 requests`
- 📈 **Weekly sparklines** — usage history stored locally so each card shows a trend line
- 🔔 **Desktop alerts** — native browser notification when any account crosses 80%
- 🍪 **Cookie helper** — pull cookies straight out of Firefox with one command
- 🔄 **Auto-refresh** — optional 2-minute polling, plus a manual refresh button
- 🛟 **Fails gracefully** — an expired cookie shows a clear per-card error, never a crash

---

## Requirements

- **Node.js 18+** (uses the built-in `fetch`; sparklines use the built-in
  `node:sqlite`, which is available on Node 22.5+/24 — on older Node the dashboard
  still works, just without history)
- A logged-in ollama.com session in your browser (to grab the cookie)

No other dependencies beyond `express` and `cheerio`.

---

## Quick start

```bash
git clone https://github.com/Brinven/OllamaDash.git
cd OllamaDash
npm install
cp config.example.json config.json
#   …edit config.json — add your account name(s) and cookie string(s)
npm start
```

Open <http://localhost:4590>.

Health check: `curl http://localhost:4590/health` → `{"status":"ok"}`

---

## Getting your cookie

ollama.com's session cookies are `HttpOnly`, so JavaScript can't read them — but a
server sending them as a plain HTTP header works fine. The easiest way to grab the
whole cookie string:

1. Log in to <https://ollama.com> in your browser.
2. Open **DevTools → Network**.
3. Reload the page.
4. Click the first document request (`settings` or `ollama.com`).
5. Under **Request Headers**, find the `Cookie:` line and copy its **entire** value.
6. Paste it into `config.json` under that account's `"cookie"` field.

> Only the cookies scoped to `ollama.com` are needed — chiefly the session cookie.
> Cookies usually last weeks to months. When one expires, that account's card shows
> **"Cookie may need refreshing"** — just repeat these steps (or use the helper below).

### …or pull it from Firefox automatically

If you use Firefox, the bundled helper reads the cookie out of your profile for you:

```bash
npm run sync-cookie -- --list                          # show profiles that have ollama cookies
npm run sync-cookie -- --account "My Account"          # auto-pick the logged-in profile
npm run sync-cookie -- --account "Work" --profile "<profile-dir>" --create
```

It copies the Firefox cookie database, extracts only the `ollama.com`-scoped
cookies, and writes them into the named account in `config.json`. Run
`npm run sync-cookie -- --help` for all options.

> **One account per Firefox profile.** Two ollama logins in the *same* profile
> overwrite each other's cookies — give each account its own profile.

---

## Configuration

`config.json` (copy it from `config.example.json`):

```json
{
  "port": 4590,
  "cache_ttl_seconds": 120,
  "accounts": [
    { "name": "My Account", "cookie": "PASTE_FULL_COOKIE_STRING_HERE" },
    { "name": "Work",       "cookie": "PASTE_FULL_COOKIE_STRING_HERE" }
  ]
}
```

| Key                 | Default | Notes                                            |
|---------------------|---------|--------------------------------------------------|
| `port`              | `4590`  | Port the dashboard listens on                    |
| `cache_ttl_seconds` | `120`   | How long fetched usage is cached, per account    |
| `accounts[].name`   | —       | Label shown on the card                          |
| `accounts[].cookie` | —       | Full cookie header string for that account       |

> **`config.json` is gitignored** — it holds your session cookies and must never
> be committed. Only `config.example.json` ships with the repo.

The server reads `config.json` **once at startup**, so restart it after any change.

---

## API

| Method | Path                    | Description                              |
|--------|-------------------------|------------------------------------------|
| GET    | `/`                     | The dashboard                            |
| GET    | `/api/usage`            | JSON array of per-account usage          |
| GET    | `/api/usage?refresh=1`  | Same, but bypasses the cache             |
| GET    | `/api/history?hours=72` | Usage history points (for sparklines)    |
| GET    | `/health`               | `{ "status": "ok" }`                     |

A usage object looks like:

```json
{
  "name": "My Account",
  "ok": true,
  "session": { "percent": 31.2, "label": "31.2% used", "resets_in": "8 hours" },
  "weekly":  { "percent": 80.9, "label": "80.9% used", "resets_in": "3 days" },
  "model_note": "gemma3:27b, 369 requests"
}
```

Failed accounts return `{ "ok": false, "error": "…" }` and render as an error card.

---

## Desktop alerts (80%+)

Click **🔔 Enable alerts** in the footer and allow notifications. After that, any
account crossing **80%** (session or weekly) fires a native desktop notification.
It fires once per crossing and re-arms when usage drops back below the threshold.
Requires a dashboard tab to be open (alerts are checked on each refresh).

---

## History & sparklines

Each card draws a weekly-usage **sparkline** from data in `history.db` — a SQLite
file created automatically in the project directory via Node's built-in driver
(no extra dependency, gitignored). The server records one point per account per
minute on a successful fetch, so the trend fills in after a couple of minutes of
uptime. Delete `history.db` to reset history.

---

## Running as a service (systemd)

The repo ships a template unit, `ollamadash.service`. Edit it to set your username
and the absolute path to the project, then install:

```bash
# 1. Edit ollamadash.service — replace REPLACE_WITH_YOUR_USERNAME and the path

sudo cp ollamadash.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ollamadash

sudo systemctl status ollamadash
curl http://localhost:4590/health
```

After changing `config.json` (or refreshing a cookie), restart the service so it
picks up the new value:

```bash
sudo systemctl restart ollamadash
```

### LAN access

The dashboard binds to all interfaces, so other machines on your network can reach
it at `http://<your-host>:4590`. If you run a firewall, allow the port from your
LAN subnet, for example:

```bash
sudo ufw allow from 192.168.1.0/24 to any port 4590
```

> There is **no authentication** on the dashboard — keep it on your LAN / VPN
> (e.g. Tailscale). Don't expose port 4590 to the public internet.

---

## Troubleshooting

| Symptom | Likely cause / fix |
|---------|--------------------|
| Card shows "Cookie may need refreshing" | Cookie expired → re-grab it (or `npm run sync-cookie`) and restart |
| All cards error at once | ollama.com may have changed its HTML; the parser logs the failure to the console |
| `fetch is not defined` | Node older than 18 — upgrade (e.g. via `nvm`) |
| Sparklines never appear | Need Node 22.5+ for `node:sqlite`, plus ~2 min of uptime to collect points |
| Alerts button says "blocked" | Notifications are blocked for the site in your browser settings |
| Edited config but nothing changed | Restart the server — config is read only at startup |

---

## How it works

1. For each account, the server sends an authenticated `GET https://ollama.com/settings`
   with the configured cookie.
2. It parses the response with **cheerio**, anchoring on the `[data-usage-meter]`
   elements (more stable than the Tailwind utility classes around them) to read the
   session and weekly percentages, reset strings, and per-model request counts.
3. Results are cached in memory per account (`cache_ttl_seconds`) and recorded to
   `history.db` for the sparklines.
4. The frontend polls `/api/usage`, renders the cards, draws sparklines from
   `/api/history`, and raises desktop notifications on threshold crossings.

If the page structure ever changes, the parser degrades to a per-account error
state instead of crashing.

---

## License

MIT — personal tooling, use it however you like.
