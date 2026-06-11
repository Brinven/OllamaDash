#!/usr/bin/env node
// sync-cookie.mjs — pull ollama.com cookies out of a Firefox profile and write
// them into config.json for a named account.
//
// Usage:
//   npm run sync-cookie -- --list                       # list profiles + which have ollama cookies
//   npm run sync-cookie -- --account "Main"             # auto-pick the profile that has ollama cookies
//   npm run sync-cookie -- --account "Account 2" --profile "vxY8Atpe.Profile 2"
//   npm run sync-cookie -- --account "New" --create     # add the account if it doesn't exist yet
//
// Notes:
//   * Reads via Node's built-in SQLite (node:sqlite, Node 22.5+/24).
//   * Only cookies scoped to ollama.com / .ollama.com are taken — those are the
//     ones the browser sends to https://ollama.com/settings.
//   * The Firefox DB is copied to a temp file before reading (Firefox keeps it
//     locked while running), including the -wal so recent logins are seen.

import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const FF_DIR = join(homedir(), '.mozilla/firefox');
const CONFIG_PATH = join(import.meta.dirname, 'config.json');

// ---- arg parsing ----------------------------------------------------------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list' || a === '-l') out.list = true;
    else if (a === '--create') out.create = true;
    else if (a === '--account' || a === '-a') out.account = argv[++i];
    else if (a === '--profile' || a === '-p') out.profile = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else out._.push(a);
  }
  return out;
}

function die(msg) {
  console.error(`\n✗ ${msg}\n`);
  process.exit(1);
}

// ---- firefox profile helpers ---------------------------------------------
function listProfiles() {
  if (!existsSync(FF_DIR)) die(`Firefox dir not found: ${FF_DIR}`);
  return readdirSync(FF_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(FF_DIR, d.name, 'cookies.sqlite')))
    .map((d) => d.name);
}

// Copy cookies.sqlite (+ wal/shm) to a temp file and return ollama cookie rows.
function readOllamaCookies(profile) {
  const base = join(FF_DIR, profile, 'cookies.sqlite');
  if (!existsSync(base)) die(`No cookies.sqlite in profile "${profile}"`);
  const tmp = join(tmpdir(), `ollamadash_ck_${process.pid}.sqlite`);
  const cleanup = () => {
    for (const ext of ['', '-wal', '-shm']) {
      try { rmSync(tmp + ext, { force: true }); } catch {}
    }
  };
  try {
    copyFileSync(base, tmp);
    for (const ext of ['-wal', '-shm']) {
      if (existsSync(base + ext)) copyFileSync(base + ext, tmp + ext);
    }
    const db = new DatabaseSync(tmp, { readOnly: true });
    const rows = db.prepare(
      "SELECT name, value, host, expiry FROM moz_cookies " +
        "WHERE host = 'ollama.com' OR host = '.ollama.com' ORDER BY name"
    ).all();
    db.close();
    return rows;
  } finally {
    cleanup();
  }
}

function buildCookieString(rows) {
  return rows.map((r) => `${r.name}=${r.value}`).join('; ');
}

// ---- main -----------------------------------------------------------------
const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(readFileSync(import.meta.filename, 'utf8').split('\n').slice(1, 22).join('\n').replace(/^\/\/ ?/gm, ''));
  process.exit(0);
}

const profiles = listProfiles();

// --list: show every profile and whether it has ollama cookies.
if (args.list) {
  console.log('\nFirefox profiles with a cookie store:\n');
  for (const p of profiles) {
    let n = 0;
    try { n = readOllamaCookies(p).length; } catch {}
    const tag = n > 0 ? `✓ ${n} ollama cookies` : '— none';
    console.log(`  ${tag.padEnd(20)}  ${p}`);
  }
  console.log('\nUse:  npm run sync-cookie -- --account "<name>" --profile "<profile>"\n');
  process.exit(0);
}

if (!args.account) {
  die('Missing --account "<name>". Run with --list to see profiles, or --help.');
}

// Resolve which profile to read.
let profile = args.profile;
if (!profile) {
  const withCookies = profiles.filter((p) => {
    try { return readOllamaCookies(p).length > 0; } catch { return false; }
  });
  if (withCookies.length === 0) die('No Firefox profile has ollama.com cookies. Log in to ollama.com first.');
  if (withCookies.length > 1) {
    die(
      `Multiple profiles have ollama cookies — pick one with --profile:\n  ` +
        withCookies.join('\n  ')
    );
  }
  profile = withCookies[0];
  console.log(`• Auto-selected profile: ${profile}`);
} else if (!profiles.includes(profile)) {
  die(`Profile "${profile}" not found. Available:\n  ${profiles.join('\n  ')}`);
}

// Read + validate cookies.
const rows = readOllamaCookies(profile);
if (rows.length === 0) die(`Profile "${profile}" has no ollama.com cookies. Log in to ollama.com in that profile.`);
const cookie = buildCookieString(rows);
const names = rows.map((r) => r.name);
if (!names.includes('__Secure-session')) {
  console.warn(`! Warning: "__Secure-session" not among cookies (${names.join(', ')}). The session may not be logged in.`);
}

// Update config.json.
if (!existsSync(CONFIG_PATH)) die(`config.json not found at ${CONFIG_PATH}`);
const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
if (!Array.isArray(cfg.accounts)) cfg.accounts = [];

let acct = cfg.accounts.find((a) => a.name.toLowerCase() === args.account.toLowerCase());
if (!acct) {
  if (!args.create) {
    die(
      `No account named "${args.account}" in config.json. ` +
        `Existing: ${cfg.accounts.map((a) => `"${a.name}"`).join(', ') || '(none)'}\n` +
        `  Add --create to create it.`
    );
  }
  acct = { name: args.account, cookie: '' };
  cfg.accounts.push(acct);
  console.log(`• Created new account "${args.account}"`);
}
acct.cookie = cookie;

writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');

console.log(
  `\n✓ Updated "${acct.name}" with ${rows.length} cookies from ${profile}` +
    `\n  (${names.join(', ')})` +
    `\n\nRestart the server (or it picks up config on next boot) to use the new cookie:` +
    `\n  sudo systemctl restart ollamadash      # if running as a service` +
    `\n  — or just rerun: node server.js\n`
);
