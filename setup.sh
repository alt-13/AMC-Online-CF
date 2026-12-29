#!/usr/bin/env bash
#
# setup.sh — one-shot bootstrap for a fresh Cloudflare account.
#
# Single-operator model: whoever runs this owns the deployment. It provisions
# the D1 database + R2 bucket, writes the D1 id into wrangler.jsonc, applies the
# schema, sets the secrets (piped via stdin — never the dashboard), and deploys.
#
# Re-runnable: existing resources are detected and skipped, so it's safe to run
# again to finish a half-done setup or ship migrations. Existing secrets are
# LEFT UNTOUCHED — a re-run never silently rotates them (rotate deliberately with
# `npx wrangler secret put <NAME>`).
#
# ROTATION CAVEAT: the saved logins of all cloud providers and the saved OMDb and
# TMDB keys are encrypted with ENCRYPTION_SECRET (which falls back to AUTH_SECRET
# when unset). Rotate the secret that encrypts them, or add ENCRYPTION_SECRET to a
# setup that had none, and they all become undecryptable and must be entered again:
# cloud sync asks to connect the provider again; OMDb and TMDB lookups fail with a
# message to re-enter the key in Settings, but a film's header just shows no new
# ratings or streaming offers. With a dedicated ENCRYPTION_SECRET, AUTH_SECRET (JWT
# signing) can be rotated on its own without touching what is saved.
#
# Usage:  ./setup.sh
set -euo pipefail
cd "$(dirname "$0")"

# Pinned to the v4 line so a future major can't silently change deploy behaviour.
WRANGLER="npx --yes wrangler@4"
DB_NAME="amc"
BUCKET_NAME="amc-posters"

say() { printf '\n\033[1;33m▸ %s\033[0m\n' "$1"; }

# --- 0. auth --------------------------------------------------------------
say "Checking Cloudflare login"
# --json: plain `whoami` exits 0 even when logged out.
$WRANGLER whoami --json >/dev/null 2>&1 || $WRANGLER login

# JS that reads the JSON array wrangler printed (on stdin) into `rows`. The regex
# skips any non-JSON lines around the array; without an array it throws.
READ_ROWS='const rows = JSON.parse(require("fs").readFileSync(0, "utf8").match(/^\[(\]|\r?\n[\s\S]*?^\])/m)[0]);'

# --- 1. D1 database -------------------------------------------------------
say "D1 database ($DB_NAME)"
# The committed database_id belongs to whoever committed it, so check it against
# the logged-in account. A failed lookup must abort: treating it as "missing"
# would create a stray database and repoint wrangler.jsonc at it.
cur_id="$(sed -n 's/.*"database_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' wrangler.jsonc)"
lookup_failed() {
  echo "$db_list"
  echo "Could not list this account's D1 databases — nothing created, wrangler.jsonc unchanged."
  echo "Check your connection and login; with several accounts, set CLOUDFLARE_ACCOUNT_ID."
  exit 1
}
db_list="$($WRANGLER d1 list --json)" || lookup_failed
# Prints the configured id if this account has it, else the id of the database
# named $DB_NAME, else nothing.
db_id="$(printf '%s\n' "$db_list" | node -e "$READ_ROWS"'
  const [, id, name] = process.argv;
  if (!rows.every((d) => d.uuid && d.name)) throw new Error("unexpected d1 list output");
  const db = rows.find((d) => d.uuid === id) || rows.find((d) => d.name === name);
  if (db) console.log(db.uuid);
' -- "$cur_id" "$DB_NAME" 2>/dev/null)" || lookup_failed
if [ -z "$db_id" ]; then
  out="$($WRANGLER d1 create "$DB_NAME" 2>&1)" || { echo "Could not create the database:"; echo "$out"; exit 1; }
  db_id="$(printf '%s' "$out" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1 || true)"
  [ -n "$db_id" ] || { echo "Could not determine database_id:"; echo "$out"; exit 1; }
  echo "  created"
fi
if [ "$db_id" = "$cur_id" ]; then
  echo "  $db_id already configured in wrangler.jsonc, skipping"
else
  # Portable in-place edit (GNU + BSD sed).
  sed -i.bak "s/\(\"database_id\"[[:space:]]*:[[:space:]]*\"\)[^\"]*\"/\1$db_id\"/" wrangler.jsonc && rm -f wrangler.jsonc.bak
  grep -q "\"$db_id\"" wrangler.jsonc || { echo "Could not write database_id $db_id into wrangler.jsonc — add it by hand."; exit 1; }
  echo "  database_id -> $db_id (was ${cur_id:-empty})"
fi

# --- 1b. custom domain (optional) -----------------------------------------
# The hostname is NOT in git — wrangler.jsonc ships the "routes" line commented
# out, so a fresh clone deploys to <name>.<subdomain>.workers.dev. Enter a
# hostname here and it gets uncommented in your working copy only.
say "Custom domain (optional)"
if grep -qE '^[[:space:]]*"routes"' wrangler.jsonc; then
  echo "  already configured in wrangler.jsonc, skipping"
else
  read -r -p "Custom domain, e.g. amc.example.com (Enter = use workers.dev): " domain || true
  if [ -n "${domain:-}" ]; then
    sed -i.bak "s|// \"routes\": \[{ \"pattern\": \"CUSTOM_DOMAIN\"|\"routes\": [{ \"pattern\": \"$domain\"|" wrangler.jsonc
    rm -f wrangler.jsonc.bak
    if ! grep -qE '^[[:space:]]*"routes"' wrangler.jsonc; then
      echo "Could not write the domain into wrangler.jsonc — add the routes line by hand."; exit 1
    fi
    echo "  routes -> $domain (zone must already be on this account)"
  else
    echo "  skipped — serving on <name>.<subdomain>.workers.dev"
  fi
fi

# --- 2. schema ------------------------------------------------------------
say "Applying schema.sql to remote D1"
$WRANGLER d1 execute "$DB_NAME" --remote --file=schema.sql

# --- 2b. migrations -------------------------------------------------------
# schema.sql is the BASELINE (CREATE TABLE IF NOT EXISTS). Every later schema
# change lives in migrations/*.sql and is applied with Wrangler's native D1
# migrations, which track what's been run in a d1_migrations table — so this is
# idempotent and safe to run on every deploy (see the deploy step / package.json).
say "Applying D1 migrations (remote)"
$WRANGLER d1 migrations apply "$DB_NAME" --remote

# --- 3. R2 bucket ---------------------------------------------------------
say "R2 bucket ($BUCKET_NAME)"
# 10004 is R2's "bucket already exists, and you own it"; anything else is a real error.
if out="$($WRANGLER r2 bucket create "$BUCKET_NAME" 2>&1)"; then
  echo "  created"
elif grep -qF '[code: 10004]' <<<"$out"; then
  echo "  already exists, skipping"
else
  echo "Could not create the bucket:"; echo "$out"; exit 1
fi

# --- 4. secrets (piped via stdin — never echoed to a file) ----------------
put_secret() {  # name  value
  printf '%s' "$2" | $WRANGLER secret put "$1" >/dev/null
  echo "  $1 set"
}

say "Secrets"
# Snapshot the secrets already set, so a re-run NEVER silently rotates one.
# Rotating AUTH_SECRET invalidates every session; rotating the key that encrypts
# saved cloud logins and OMDb/TMDB keys makes them unreadable. Both are set only if
# missing. A failed lookup must abort: treating it as "none set" would overwrite
# live ones.
secrets_failed() {
  echo "$secret_list"
  echo "Could not list the Worker's secrets — no secrets changed, nothing deployed."
  echo "Check your connection and login, then run this again."
  exit 1
}
if secret_list="$($WRANGLER secret list 2>&1)"; then
  # One name per line.
  existing_secrets="$(printf '%s\n' "$secret_list" | node -e "$READ_ROWS"'
    if (!rows.every((s) => s.name)) throw new Error("unexpected secret list output");
    for (const s of rows) console.log(s.name);
  ' 2>/dev/null)" || secrets_failed
elif grep -qE 'Worker "[^"]+" not found\.' <<<"$secret_list"; then
  existing_secrets=""  # first run: `secret put` below creates the Worker
else
  secrets_failed
fi
has_secret() {  # name
  # No pipe: with pipefail, grep -q exiting early can make a match look like a miss.
  grep -qxF "$1" <<<"$existing_secrets"
}

# AUTH_SECRET: the trust anchor. Set once; offer a strong random default.
if has_secret AUTH_SECRET; then
  echo "  AUTH_SECRET already set — leaving it untouched"
  echo "  (rotate deliberately with: npx wrangler secret put AUTH_SECRET)"
else
  gen="$(openssl rand -base64 32 2>/dev/null || head -c 32 /dev/urandom | base64)"
  read -r -p "AUTH_SECRET (Enter = generate a random 32-byte key): " auth_secret || true
  put_secret AUTH_SECRET "${auth_secret:-$gen}"
  [ -z "${auth_secret:-}" ] && echo "  (generated — you never need to see it; it stays in Cloudflare)"
fi

# ENCRYPTION_SECRET: encrypts saved cloud logins and OMDb/TMDB keys. Kept separate
# from AUTH_SECRET so JWT-signing can be rotated without bricking them. Set only
# the FIRST time — see the ROTATION CAVEAT at the top.
if has_secret ENCRYPTION_SECRET; then
  echo "  ENCRYPTION_SECRET already set — leaving it untouched"
else
  enc_gen="$(openssl rand -base64 32 2>/dev/null || head -c 32 /dev/urandom | base64)"
  # The snapshot predates this run, so this is true only on an existing setup.
  if has_secret AUTH_SECRET; then
    echo "  WARNING: this setup already encrypts saved cloud logins and OMDb/TMDB keys with"
    echo "  AUTH_SECRET. Setting ENCRYPTION_SECRET now makes them all unreadable, and they"
    echo "  must be entered again. Press Enter at both prompts to leave it unset."
  fi
  read -r -p "ENCRYPTION_SECRET (Enter = no value; the next prompt offers to generate one): " enc_secret || true
  if [ -n "${enc_secret:-}" ]; then
    put_secret ENCRYPTION_SECRET "$enc_secret"
  else
    read -r -p "  No value entered — generate a dedicated one now? [y/N]: " enc_yn || true
    case "${enc_yn:-}" in
      [yY]*) put_secret ENCRYPTION_SECRET "$enc_gen"
             echo "  (generated — set once; do not rotate or stored credentials become unreadable)" ;;
      *)     echo "  ENCRYPTION_SECRET skipped (credentials will be encrypted under AUTH_SECRET)" ;;
    esac
  fi
fi

# OMDb key is set per-user in-app (Settings → OMDb API key), encrypted at rest,
# so no OMDb secret is needed to deploy. An operator can still set a shared
# fallback manually if they want one for every user:
#   npx wrangler secret put OMDB_API_KEY
echo "  OMDb key: set per-user in-app (Settings) — no deploy secret needed"

# --- 5. deploy ------------------------------------------------------------
say "Building frontend + deploying worker"
npx vite build
$WRANGLER deploy

say "Done — your AMC instance is live 🎬"
