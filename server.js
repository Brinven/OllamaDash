'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');
const cheerio = require('cheerio');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CONFIG_PATH = path.join(__dirname, 'config.json');

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(
      `\n[ollamadash] config.json not found at ${CONFIG_PATH}\n` +
        `Copy config.example.json to config.json and add your cookies.\n`
    );
    process.exit(1);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    console.error(`[ollamadash] config.json is not valid JSON: ${err.message}`);
    process.exit(1);
  }
  return {
    port: raw.port || 4590,
    cache_ttl_seconds:
      typeof raw.cache_ttl_seconds === 'number' ? raw.cache_ttl_seconds : 120,
    accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
  };
}

const config = loadConfig();

// ---------------------------------------------------------------------------
// History (SQLite via Node's built-in driver — no extra dependency)
// ---------------------------------------------------------------------------

const HISTORY_PATH = path.join(__dirname, 'history.db');
let historyDb = null;
try {
  const { DatabaseSync } = require('node:sqlite');
  historyDb = new DatabaseSync(HISTORY_PATH);
  historyDb.exec(
    `CREATE TABLE IF NOT EXISTS usage_history (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       account TEXT NOT NULL,
       ts INTEGER NOT NULL,
       session_pct REAL,
       weekly_pct REAL
     );
     CREATE INDEX IF NOT EXISTS idx_hist_acct_ts ON usage_history(account, ts);`
  );
} catch (err) {
  console.error(
    `[ollamadash] history DB unavailable (sparklines disabled): ${err.message}`
  );
  historyDb = null;
}

const lastHistoryInsert = new Map(); // account name -> ms of last insert

// Record one data point per account, throttled to at most one per minute so the
// table doesn't balloon under manual ?refresh=1 spam.
function recordHistory(account, sessionPct, weeklyPct) {
  if (!historyDb) return;
  const now = Date.now();
  if (now - (lastHistoryInsert.get(account) || 0) < 60000) return;
  lastHistoryInsert.set(account, now);
  try {
    historyDb
      .prepare(
        'INSERT INTO usage_history (account, ts, session_pct, weekly_pct) VALUES (?, ?, ?, ?)'
      )
      .run(account, now, sessionPct, weeklyPct);
  } catch (err) {
    console.error(`[ollamadash] history insert failed: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Scraping
// ---------------------------------------------------------------------------

const SETTINGS_URL = 'https://ollama.com/settings';
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/126.0.0.0 Safari/537.36';

async function fetchSettingsHtml(cookie) {
  const res = await fetch(SETTINGS_URL, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Cookie: cookie,
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
    },
  });

  // A redirect (usually to /signin) means the cookie is not valid.
  if (res.status >= 300 && res.status < 400) {
    throw new Error('Cookie expired or not authenticated (redirected to login)');
  }
  if (!res.ok) {
    throw new Error(`Unexpected HTTP ${res.status} from ollama.com`);
  }
  return res.text();
}

// Pull "45.8" out of a string like "45.8% used".
function parsePercent(text) {
  if (!text) return null;
  const m = text.match(/([\d.]+)\s*%/);
  return m ? parseFloat(m[1]) : null;
}

// Turn "Resets in 4 hours." into "4 hours".
function parseResets(text) {
  if (!text) return null;
  const m = text.match(/resets?\s+in\s+(.+?)\.?\s*$/i);
  if (m) return m[1].trim();
  return text.trim() || null;
}

// Given a [data-usage-meter] element, walk to its sibling label/percent block,
// its following reset element, and the per-model segments inside it. Anchoring on
// data-usage-meter keeps us robust to Tailwind class churn (see CLAUDE.md
// "CRITICAL ACCURACY — PARSER").
function extractBlock($, meterEl) {
  const $meter = $(meterEl);

  // 1. Label + percent live in the immediately preceding `div.flex` sibling.
  let $labelRow = $meter.prev();
  // Be forgiving: skip back over non-matching siblings to find the flex row.
  let guard = 0;
  while ($labelRow.length && !$labelRow.is('div') && guard < 4) {
    $labelRow = $labelRow.prev();
    guard++;
  }
  const spans = $labelRow.find('span');
  const label = spans.length ? $(spans[0]).text().trim() : null;
  const percentText =
    spans.length > 1 ? $(spans[spans.length - 1]).text().trim() : null;

  // 2. Reset string lives in the immediately following sibling element. On the
  //    live page this is a <div class="local-time"> (historically a <p>), so we
  //    accept any following element whose text reads "Resets in …".
  let $reset = $meter.next();
  guard = 0;
  while (
    $reset.length &&
    !/resets?\s+in/i.test($reset.text()) &&
    guard < 4
  ) {
    $reset = $reset.next();
    guard++;
  }
  const resetText = $reset.length ? $reset.text().trim() : null;

  // 3. Per-model breakdown: each bar segment carries data-model + data-requests
  //    (e.g. <button data-usage-segment data-model="gemma4:31b" data-requests="369">).
  const segments = $meter
    .find('[data-usage-segment]')
    .toArray()
    .map((seg) => {
      const $seg = $(seg);
      const model = $seg.attr('data-model');
      const reqs = $seg.attr('data-requests');
      if (!model) return null;
      const n = parseInt(reqs, 10);
      const reqStr = Number.isFinite(n)
        ? `${n} request${n === 1 ? '' : 's'}`
        : null;
      return reqStr ? `${model}, ${reqStr}` : model;
    })
    .filter(Boolean);

  return {
    label: label || null,
    percentText: percentText || null,
    resetText: resetText || null,
    modelNote: segments.length ? segments.join(' · ') : null,
  };
}

function parseUsage(html) {
  const $ = cheerio.load(html);
  const meters = $('[data-usage-meter]');

  if (meters.length === 0) {
    throw new Error(
      'No usage meters found — page structure may have changed or cookie invalid'
    );
  }

  // Classify each meter by its label text (session vs weekly), falling back to
  // document order (session first, weekly second) if labels are missing.
  const blocks = meters
    .toArray()
    .map((el) => extractBlock($, el));

  let session = null;
  let weekly = null;

  for (const b of blocks) {
    const lbl = (b.label || '').toLowerCase();
    if (lbl.includes('session') && !session) session = b;
    else if (lbl.includes('week') && !weekly) weekly = b;
  }
  // Positional fallback.
  if (!session && blocks[0]) session = blocks[0];
  if (!weekly && blocks[1]) weekly = blocks[1];

  const toUsage = (b) =>
    b
      ? {
          percent: parsePercent(b.percentText),
          label: b.percentText || null,
          resets_in: parseResets(b.resetText),
        }
      : null;

  // Model breakdown, e.g. "gemma4:31b, 369 requests" — pulled from the bar
  // segments. Prefer the weekly block (more meaningful), fall back to session.
  const model_note =
    (weekly && weekly.modelNote) || (session && session.modelNote) || null;

  if (!session && !weekly) {
    throw new Error('Found usage meters but could not extract any values');
  }

  return {
    session: toUsage(session),
    weekly: toUsage(weekly),
    model_note,
  };
}

// ---------------------------------------------------------------------------
// Cache + per-account orchestration
// ---------------------------------------------------------------------------

const cache = new Map(); // name -> { data, fetchedAt (ms) }

async function getAccountUsage(account, { refresh }) {
  const now = Date.now();
  const ttlMs = config.cache_ttl_seconds * 1000;
  const cached = cache.get(account.name);

  if (!refresh && cached && now - cached.fetchedAt < ttlMs) {
    return { ...cached.data, cached: true };
  }

  const fetched_at = new Date().toISOString();

  if (!account.cookie || account.cookie.includes('PASTE_FULL_COOKIE_STRING')) {
    const data = {
      name: account.name,
      ok: false,
      error: 'No cookie configured',
      fetched_at,
    };
    return { ...data, cached: false };
  }

  try {
    const html = await fetchSettingsHtml(account.cookie);
    const parsed = parseUsage(html);
    const data = {
      name: account.name,
      ok: true,
      fetched_at,
      session: parsed.session,
      weekly: parsed.weekly,
      model_note: parsed.model_note,
    };
    cache.set(account.name, { data, fetchedAt: now });
    recordHistory(
      account.name,
      parsed.session ? parsed.session.percent : null,
      parsed.weekly ? parsed.weekly.percent : null
    );
    return { ...data, cached: false };
  } catch (err) {
    console.error(`[ollamadash] ${account.name}: ${err.message}`);
    const data = {
      name: account.name,
      ok: false,
      error: err.message || 'Cookie expired or parse failed',
      fetched_at,
    };
    // Don't cache failures — we want the next poll to retry promptly.
    return { ...data, cached: false };
  }
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------

const app = express();

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.get('/api/usage', async (req, res) => {
  const refresh = req.query.refresh === '1';
  try {
    const results = await Promise.all(
      config.accounts.map((acct) => getAccountUsage(acct, { refresh }))
    );
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/history', (req, res) => {
  if (!historyDb) return res.json({});
  // Clamp the window to [1 hour, 30 days]; default 72 hours.
  const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 72, 1), 24 * 30);
  const since = Date.now() - hours * 3600 * 1000;
  try {
    const rows = historyDb
      .prepare(
        'SELECT account, ts, session_pct, weekly_pct FROM usage_history ' +
          'WHERE ts >= ? ORDER BY ts ASC'
      )
      .all(since);
    const out = {};
    for (const r of rows) {
      if (!out[r.account]) out[r.account] = [];
      out[r.account].push({ ts: r.ts, s: r.session_pct, w: r.weekly_pct });
    }
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT ? Number(process.env.PORT) : config.port;

app.listen(PORT, () => {
  console.log(
    `[ollamadash] listening on http://0.0.0.0:${PORT} ` +
      `(${config.accounts.length} account(s), cache ${config.cache_ttl_seconds}s, ` +
      `history ${historyDb ? 'on' : 'off'})`
  );
});
