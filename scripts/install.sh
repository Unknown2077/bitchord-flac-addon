#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/Unknown2077/bitchord-flac-addon.git"
INSTALL_DIR="${INSTALL_DIR:-$HOME/bitchord-flac-addon}"

info() { printf '\n==> %s\n' "$1"; }
err() { printf '\nError: %s\n' "$1" >&2; exit 1; }

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || return 1
}

if ! need_cmd git; then
  if [ "$(uname -s)" = "Darwin" ]; then
    err "git is required. Install it with: xcode-select --install"
  fi
  err "git is required. Install it via your package manager (e.g. sudo apt install git / sudo pacman -S git)."
fi

if ! need_cmd node || ! need_cmd npm; then
  if [ "$(uname -s)" = "Darwin" ]; then
    err "Node.js 22.12+ is required. Install it with: brew install node (or https://nodejs.org/)"
  fi
  err "Node.js 22.12+ is required. Install it from https://nodejs.org/ or your package manager."
fi

if ! node -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit(maj>22||(maj===22&&min>=12)?0:1)'; then
  err "Node.js $(node -v) is too old. Please upgrade to Node.js 22.12+ (https://nodejs.org/)."
fi

if [ -d "$INSTALL_DIR/.git" ]; then
  info "Updating existing clone in $INSTALL_DIR"
  git -C "$INSTALL_DIR" pull --ff-only
elif [ -e "$INSTALL_DIR" ]; then
  err "$INSTALL_DIR already exists and is not a git repo. Set INSTALL_DIR to another path and retry."
else
  info "Cloning bitchord-flac-addon into $INSTALL_DIR"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"

info "Installing dependencies"
npm install --no-audit --no-fund

if ! npx wrangler whoami >/dev/null 2>&1; then
  info "Signing in to Cloudflare (a browser window will open)"
  npx wrangler login
fi

info "Deploying Worker to Cloudflare"
DEPLOY_LOG="$(mktemp)"
trap 'rm -f "$DEPLOY_LOG"' EXIT
npx wrangler deploy 2>&1 | tee "$DEPLOY_LOG"

WORKER_URL="$(grep -Eo 'https://[A-Za-z0-9._-]+\.workers\.dev' "$DEPLOY_LOG" | head -n 1 || true)"
if [ -z "$WORKER_URL" ]; then
  err "Deploy finished, but could not detect your workers.dev URL from Wrangler output."
fi

SECRET_TOKEN=""
HAS_EXISTING_SECRET=0
if npx wrangler secret list 2>/dev/null | grep -q '"ADDON_SECRET"'; then
  HAS_EXISTING_SECRET=1
  info "Keeping existing ADDON_SECRET already configured on Cloudflare"
else
  LOCK_REPLY="Y"
  if [ "${ALLOW_PUBLIC:-0}" = "1" ]; then
    LOCK_REPLY="n"
  elif [ -r /dev/tty ] && [ -w /dev/tty ]; then
    printf '\nLock this Worker behind a private ADDON_SECRET token? (Recommended to block scrapers) [Y/n]: ' >/dev/tty
    read -r LOCK_REPLY </dev/tty || LOCK_REPLY="Y"
  fi
  case "$LOCK_REPLY" in
    [nN]|[nN][oO])
      printf '\nWarning: leaving this Worker public can allow bots to exhaust Cloudflare'\''s 100k/day free limit.\n' >&2
      ;;
    *)
      SECRET_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(18).toString("base64url"))')"
      info "Uploading ADDON_SECRET to Cloudflare"
      printf '%s' "$SECRET_TOKEN" | npx wrangler secret put ADDON_SECRET >/dev/null
      ;;
  esac
fi

if [ -n "$SECRET_TOKEN" ]; then
  MANIFEST_URL="${WORKER_URL}/${SECRET_TOKEN}/manifest.json"
elif [ "$HAS_EXISTING_SECRET" -eq 1 ]; then
  MANIFEST_URL="${WORKER_URL}/<YOUR_EXISTING_ADDON_SECRET>/manifest.json"
else
  MANIFEST_URL="${WORKER_URL}/manifest.json"
fi

printf '\n============================================================\n'
printf 'Deployment complete.\n\n'
printf 'Add this Manifest URL in BitChord:\n'
printf '  BitChord -> Settings -> Sources -> Add Addon\n\n'
printf '  %s\n\n' "$MANIFEST_URL"
printf 'To update later, re-run this installer or run:\n'
printf '  cd "%s" && git pull && npm run deploy\n' "$INSTALL_DIR"
printf '============================================================\n'
