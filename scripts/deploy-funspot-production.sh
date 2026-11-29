#!/usr/bin/env bash
set -Eeuo pipefail

# Full production pipeline for the checked-out Funspot branch.
# The Netlify site ID is pinned to the existing www.funspot.co.ke project.
readonly SITE_ID="ae14de5d-a44e-460f-86c7-5bbde4f0efa2"
readonly REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly WEB_DIR="$REPO_ROOT/apps/web"
readonly DIST_DIR="$WEB_DIR/dist"

# Use the production contact address unless the deploy environment overrides it.
# The public-page generator rejects missing, placeholder, or malformed addresses.
export FUNSPOT_CONTACT_EMAIL="${FUNSPOT_CONTACT_EMAIL:-engineercapi@gmail.com}"

# Allow Windows Git Bash users to select npm.cmd explicitly when needed:
#   NPM_BIN=npm.cmd bash scripts/deploy-funspot-production.sh
NPM_BIN="${NPM_BIN:-npm}"
if ! command -v "$NPM_BIN" >/dev/null 2>&1; then
  printf 'ERROR: npm executable not found: %s\n' "$NPM_BIN" >&2
  exit 1
fi

cd "$REPO_ROOT"
printf '\n== Funspot production deployment ==\n'
printf 'Repository: %s\n' "$REPO_ROOT"
printf 'Branch:     %s\n' "$(git branch --show-current)"
printf 'Site:       https://www.funspot.co.ke (%s)\n' "$SITE_ID"
printf 'Contact:    %s\n\n' "$FUNSPOT_CONTACT_EMAIL"

# Install exactly what the committed lockfile specifies.
printf '== Installing locked dependencies ==\n'
"$NPM_BIN" ci

# Run the repository's existing automated checks before creating production files.
printf '\n== Running tests ==\n'
"$NPM_BIN" run test:core
"$NPM_BIN" run test:web:notification-normalizer
"$NPM_BIN" run test:web:contact-email

printf '\n== Type checking ==\n'
"$NPM_BIN" run typecheck:core
"$NPM_BIN" run typecheck:web

printf '\n== Linting web app ==\n'
"$NPM_BIN" run lint:web

printf '\n== Building production web app ==\n'
"$NPM_BIN" run build:web

# The master branch build is the static public homepage + /app SPA.
# Do not require stale SSR artifacts or a Netlify function that this branch
# does not generate.
for required_file in \
  "$DIST_DIR/index.html" \
  "$DIST_DIR/app/index.html" \
  "$DIST_DIR/robots.txt" \
  "$DIST_DIR/sitemap.xml" \
  "$DIST_DIR/ads.txt"; do
  if [[ ! -f "$required_file" ]]; then
    printf 'ERROR: Build output is missing required file: %s\n' "$required_file" >&2
    exit 1
  fi
done

printf '\n== Deploying to the pinned production Netlify site ==\n'
if command -v cygpath >/dev/null 2>&1; then
  NETLIFY_DIST_DIR="$(cygpath -aw "$DIST_DIR")"
  NETLIFY_CONFIG="$(cygpath -aw "$REPO_ROOT/netlify.toml")"
else
  NETLIFY_DIST_DIR="$DIST_DIR"
  NETLIFY_CONFIG="$REPO_ROOT/netlify.toml"
fi

cd "$WEB_DIR"
"$NPM_BIN" exec --yes --package=netlify-cli@latest -- netlify deploy \
  --config "$NETLIFY_CONFIG" \
  --site "$SITE_ID" \
  --dir "$NETLIFY_DIST_DIR" \
  --prod \
  --no-build

printf '\nProduction deployment command completed.\n'
printf 'Run scripts/verify-funspot-crawlers.sh to verify crawler responses.\n'
