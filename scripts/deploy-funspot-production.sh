#!/usr/bin/env bash
set -Eeuo pipefail

readonly SITE_ID="ae14de5d-a44e-460f-86c7-5bbde4f0efa2"
readonly APP_FILTER="funspot-web"
readonly REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly WEB_DIR="$REPO_ROOT/apps/web"
readonly DIST_DIR="$WEB_DIR/dist"

export FUNSPOT_CONTACT_EMAIL="${FUNSPOT_CONTACT_EMAIL:-engineercapi@gmail.com}"
NPM_BIN="${NPM_BIN:-npm}"
DEPLOY_ONLY="${DEPLOY_ONLY:-0}"

if ! command -v "$NPM_BIN" >/dev/null 2>&1; then
  printf 'ERROR: npm executable not found: %s\n' "$NPM_BIN" >&2
  exit 1
fi

cd "$REPO_ROOT"
printf '\n== Funspot production deployment ==\n'
printf 'Repository: %s\n' "$REPO_ROOT"
printf 'Branch:     %s\n' "$(git branch --show-current)"
printf 'Site:       https://www.funspot.co.ke (%s)\n' "$SITE_ID"
printf 'Monorepo app: %s\n' "$APP_FILTER"

if [[ "$DEPLOY_ONLY" != "1" ]]; then
  printf 'Contact:    %s\n\n' "$FUNSPOT_CONTACT_EMAIL"
  printf '== Installing locked dependencies ==\n'
  "$NPM_BIN" ci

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
else
  printf '\n== Deploy-only mode: reusing the already verified production build ==\n'
fi

for required_file in \
  "$DIST_DIR/index.html" \
  "$DIST_DIR/app/index.html" \
  "$DIST_DIR/robots.txt" \
  "$DIST_DIR/sitemap.xml" \
  "$DIST_DIR/ads.txt"; do
  if [[ ! -f "$required_file" ]]; then
    printf 'ERROR: Missing build output: %s\n' "$required_file" >&2
    exit 1
  fi
done

if command -v cygpath >/dev/null 2>&1; then
  NETLIFY_DIST_DIR="$(cygpath -aw "$DIST_DIR")"
else
  NETLIFY_DIST_DIR="$DIST_DIR"
fi

# Explicitly bind the detected monorepo app to the existing production site.
# The filter prevents Netlify CLI from prompting for an app or selecting
# the wrong workspace. The site ID prevents creation of a new project.
printf '\n== Linking %s to the existing production site ==\n' "$APP_FILTER"
"$NPM_BIN" exec --yes --package=netlify-cli@latest -- netlify link \
  --filter "$APP_FILTER" \
  --id "$SITE_ID"

printf '\n== Deploying production files ==\n'
"$NPM_BIN" exec --yes --package=netlify-cli@latest -- netlify deploy \
  --filter "$APP_FILTER" \
  --site "$SITE_ID" \
  --dir "$NETLIFY_DIST_DIR" \
  --prod \
  --no-build

printf '\nProduction deployment command completed.\n'
