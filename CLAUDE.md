# OllamaDash — CLAUDE.md

Personal dashboard that displays Ollama cloud usage (session + weekly limits) for
multiple accounts in a single browser tab. No API exists for this data; the server
fetches https://ollama.com/settings as an authenticated HTTP GET and parses the
server-rendered HTML.

---

## 1. Stack

| Layer        | Technology                                   |
|--------------|----------------------------------------------|
| Runtime      | Node.js 18+ (native fetch available)         |
| Server       | Express 4                                    |
| HTML parsing | cheerio                                      |
| Config       | `config.json` (plain file, gitignored)       |
| Frontend     | Vanilla HTML / CSS / JS (single file)        |
| Process mgr  | systemd (Linux Mint box, matches Ollama svc) |
| Port         | **4590**                                     |
| Deploy host  | Linux box on the LAN                          |

No database. No build step. No framework. This is intentionally tiny.

---

## 2. Project Structure

```
ollamadash/
  server.js          ← Express server + scraping logic
  public/
    index.html       ← Single-page dashboard (HTML/CSS/JS)
  config.json        ← Account list (gitignored)
  config.example.json
  package.json
  ollamadash.service ← systemd unit file
  README.md
```

---

## 3. Config Schema

`config.json` (lives at project root, never committed):

```json
{
  "port": 4590,
  "cache_ttl_seconds": 120,
  "accounts": [
    {
      "name": "Main",
      "cookie": "PASTE_FULL_COOKIE_STRING_HERE"
    },
    {
      "name": "Account 2",
      "cookie": "PASTE_FULL_COOKIE_STRING_HERE"
    }
  ]
}
```

`config.example.json` ships with the repo with placeholder values and a comment
block explaining how to get the cookie (see Section 8).

`cache_ttl_seconds` defaults to 120 if absent.

---

## 4. Server Logic (`server.js`)

### 4a. Per-account fetch

For each account, make an authenticated GET:

```
GET https://ollama.com/settings
Headers:
  Cookie: <value from config>
  User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ...
  Accept: text/html
```

The response is ~26 KB of server-rendered HTML. The session and auth cookies are
HttpOnly so they cannot be read by JavaScript in the browser — but our Node.js
backend sends them as plain HTTP headers, which works fine.

### 4b. Cheerio parsing

The HTML structure (confirmed by live inspection June 2026):

```html
<!-- Each stat block looks like this: -->
<div class="flex justify-between mb-2">
  <span class="text-sm">Session usage</span>
  <span class="text-sm ">45.8% used</span>   <!-- note trailing space in class -->
</div>
<div class="relative group" data-usage-meter ...>
  <!-- bar element; may carry numeric value as attribute or style -->
</div>
<p ...>Resets in 4 hours.</p>

<!-- Weekly block has same structure: -->
<div class="flex justify-between mb-2">
  <span class="text-sm ">Weekly usage</span>
  <span class="text-sm ">79.9% used</span>
</div>
<div class="relative group" data-usage-meter ...></div>
<p ...>Resets in 3 days.</p>
```

**Use `data-usage-meter` as the anchor selector** — it is more stable than class
names which may be Tailwind-generated and subject to change.

Extraction strategy:
1. Find all `[data-usage-meter]` elements (expect 2 per page: session, weekly).
2. Walk to the immediately preceding sibling `div.flex` to get the label and
   percentage text.
3. Walk to the immediately following `<p>` element to get the reset string.
4. Parse the percentage float from the "X% used" string.
5. Also extract the model breakdown line if present (e.g. "gemma4:31b, 366 requests")
   — this appears as a text node near the weekly block.

### ⚠️ CRITICAL ACCURACY — PARSER

Do NOT hardcode CSS class names as primary selectors. Classes on this page appear
to be Tailwind utility classes that can change. Always anchor to `data-usage-meter`
and traverse relative to it. If the page structure changes and parsing fails,
the server must return a clear error object per account rather than crashing.

### 4c. Caching

Cache parsed results in memory per account. Return cached data if age <
`cache_ttl_seconds`. Each call to `GET /api/usage` checks the cache first.
On a forced refresh (query param `?refresh=1`), bypass cache.

### 4d. API Endpoints

| Method | Path              | Description                                     |
|--------|-------------------|-------------------------------------------------|
| GET    | `/`               | Serves `public/index.html`                      |
| GET    | `/api/usage`      | Returns JSON array of account usage objects     |
| GET    | `/api/usage?refresh=1` | Bypasses cache, forces fresh fetch        |
| GET    | `/health`         | Returns `{ "status": "ok" }`                    |

### 4e. Response Shape

```json
[
  {
    "name": "Main",
    "ok": true,
    "cached": false,
    "fetched_at": "2026-06-10T20:00:00Z",
    "session": {
      "percent": 45.8,
      "label": "45.8% used",
      "resets_in": "4 hours"
    },
    "weekly": {
      "percent": 79.9,
      "label": "79.9% used",
      "resets_in": "3 days"
    },
    "model_note": "gemma4:31b, 366 requests"
  },
  {
    "name": "Account 2",
    "ok": false,
    "error": "Cookie expired or parse failed",
    "fetched_at": "2026-06-10T20:00:00Z"
  }
]
```

If `ok: false`, the card in the UI shows an error state with the account name and
a "cookie may need refreshing" message.

---

## 5. Frontend (`public/index.html`)

Single self-contained file. No external dependencies (no CDN, no npm for frontend).

**Layout:**
- Dark background (`#0f0f0f`)
- Page title: "OllamaDash" top-left, small and understated
- Account cards in a horizontal flex row (wraps on narrow screens)
- Each card:
  - Account name as card header
  - Two progress bars: Session (top), Weekly (bottom)
  - Bar color: green below 70%, amber 70–90%, red above 90%
  - Percentage label right-aligned next to bar
  - "Resets in X" in small muted text below each bar
  - `model_note` in small italic text at card bottom if present
  - Error state: grey card, lock icon, "Cookie may need refreshing"
- Footer: "Last updated: [timestamp]" + "Refresh" button
- Auto-refresh: checkbox "Auto-refresh (2 min)" — calls `/api/usage` on interval

**Behavior:**
- On load: fetch `/api/usage`, render cards
- Refresh button: fetch `/api/usage?refresh=1`, re-render
- Auto-refresh: if checked, poll every 120 seconds
- No page reload needed

---

## 6. Deployment (systemd)

### `ollamadash.service`

```ini
[Unit]
Description=OllamaDash — Ollama usage dashboard
After=network.target

[Service]
Type=simple
User=REPLACE_WITH_YOUR_LINUX_USERNAME
WorkingDirectory=/home/REPLACE_WITH_YOUR_LINUX_USERNAME/apps/ollamadash
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

### Install commands (run as the linux user, then sudo for enable):

```bash
# Install deps
npm install

# Copy unit file
sudo cp ollamadash.service /etc/systemd/system/

# Enable and start
sudo systemctl daemon-reload
sudo systemctl enable ollamadash
sudo systemctl start ollamadash

# Verify
sudo systemctl status ollamadash
curl http://localhost:4590/health
```

**Replace `REPLACE_WITH_YOUR_LINUX_USERNAME`** in the service file with the actual
username before running. Claude Code should ask for this or detect it via `$USER`
during setup.

---

## 7. Gotchas

1. **Cookie expiry** — Session cookies on ollama.com likely last weeks to a few
   months. When a cookie expires, the server returns `ok: false` for that account.
   To refresh: log in to ollama.com in a browser → DevTools → Application tab →
   Cookies → ollama.com → copy the full cookie string → paste into `config.json`.

2. **UFW on Linux box** — Port 4590 needs to be allowed on the Linux box firewall
   if accessing from LAN. An existing UFW rule for your LAN subnet on port 11434
   does NOT cover 4590. Add (substitute your subnet):
   ```bash
   sudo ufw allow from 192.168.1.0/24 to any port 4590
   ```
   This is LAN-only access; do not expose to the wider internet.

3. **Tailscale access** — The dashboard will be accessible from any machine on the
   Tailnet at `http://<linux-tailscale-hostname>:4590`. No additional config needed
   since Tailscale already runs on this machine.

4. **Cheerio parse drift** — If the usage numbers stop appearing, the ollama.com
   HTML structure likely changed. The parser must degrade gracefully (`ok: false`)
   rather than throw. Log the raw HTML snippet to aid debugging.

5. **Node.js version** — Use Node 18+ for native `fetch`. If the Linux box has an
   older Node, either install a newer version via `nvm` or add `node-fetch` as a
   dependency. Check with `node --version` first.

6. **Config not in repo** — `config.json` contains session cookies. It is
   gitignored. The repo ships `config.example.json` only.

---

## 8. README (cookie instructions summary)

The README must include a clear "How to get your cookie" section:

1. Log in to https://ollama.com
2. Open DevTools → Application tab → Storage → Cookies → https://ollama.com
3. Find the session/auth cookie(s) — look for names like `__session`, `auth_token`,
   or similar (the exact name may vary)
4. Right-click → Copy Value, or select and copy the Value field
5. You may need to copy ALL cookies as a single header string. To do this:
   - Open DevTools → Network tab
   - Reload the page
   - Click the first document request
   - Under Request Headers, find the `Cookie:` line
   - Copy the full value
6. Paste into `config.json` under the relevant account's `"cookie"` field

---

## 9. Must-Have / Nice-to-Have / Non-Goals

### Must-Have (MVP)
- [x] Express server fetches and parses usage for N accounts from config
- [x] In-memory cache with TTL
- [x] Single-page dashboard with account cards
- [x] Progress bars with color thresholds (green/amber/red)
- [x] Graceful error state per account (expired cookie, parse failure)
- [x] systemd service file + install instructions
- [x] Manual refresh button + auto-refresh toggle
- [x] `config.example.json`

### Nice-to-Have (post-MVP)
- Simple web UI to update cookie values (avoids manual config.json edits)
- Desktop notification when any account hits 80%+
- Historical sparkline (SQLite, optional)

### Non-Goals
- No auth on the dashboard itself (LAN/Tailnet only, personal use)
- No mobile-optimized layout (it's fine)
- No Docker container
- No public deployment

---

## 10. Risks

| Risk | Mitigation |
|------|------------|
| ollama.com HTML structure changes | Anchor on `data-usage-meter`; degrade to `ok:false` gracefully |
| Cookie expires | Clear error state in UI; README documents refresh procedure |
| Node version on Linux box too old | Check `node --version` first; fallback to `node-fetch` |
| UFW blocks LAN access | Document the `ufw allow` command explicitly |

---

## 11. Build Checklist

- [ ] `node --version` confirms 18+ on Linux box (or install nvm)
- [ ] `npm install` succeeds
- [ ] `config.json` created from example with real cookies
- [ ] `GET /health` returns 200
- [ ] `GET /api/usage` returns valid data for at least one account
- [ ] Cards render correctly in browser at `http://localhost:4590`
- [ ] Progress bar colors correct at 0%, 75%, 95% (test with mock data if needed)
- [ ] Error card renders correctly when cookie field is empty/fake
- [ ] Auto-refresh cycles without page reload
- [ ] UFW rule added for port 4590
- [ ] systemd service installed, enabled, and survives `sudo systemctl restart ollamadash`
- [ ] Accessible from another machine on LAN at `http://<your-host>:4590`
- [ ] `config.json` is NOT committed to git (verify `.gitignore`)

---

## 12. MEMORY

**Hindsight bank:** `axly-infra` with tags `project:ollamadash`, `type:dashboard`,
`type:scraper`

No dedicated bank warranted — this is a small personal utility with no complex
domain model. Store port assignment, stack decisions, and the cookie-refresh
gotcha in axly-infra.

**Ib:** Not applicable (no relational or personal-context content).

---

*Built by Axly's Customs — personal tooling, shipped shippable.*
