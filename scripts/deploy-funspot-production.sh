#!/usr/bin/env bash
set -Eeuo pipefail

readonly SITE_ID="ae14de5d-a44e-460f-86c7-5bbde4f0efa2"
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
  "$DIST_DIR/ads.txt" \
  "$REPO_ROOT/netlify.toml"; do
  if [[ ! -f "$required_file" ]]; then
    printf 'ERROR: Missing required deployment file: %s\n' "$required_file" >&2
    exit 1
  fi
done

if command -v cygpath >/dev/null 2>&1; then
  NETLIFY_DIST_DIR="$(cygpath -aw "$DIST_DIR")"
else
  NETLIFY_DIST_DIR="$DIST_DIR"
fi

# Run Netlify CLI outside the monorepo. Its monorepo resolver otherwise
# intercepts manual --dir deployments and attempts workspace project lookup.
# The temporary directory carries the site's redirects/config while --site
# pins the upload to the existing production site.
DEPLOY_CONTEXT="$(mktemp -d "${TMPDIR:-/tmp}/funspot-netlify-deploy.XXXXXX")"
trap 'rm -rf "$DEPLOY_CONTEXT"' EXIT
cp "$REPO_ROOT/netlify.toml" "$DEPLOY_CONTEXT/netlify.toml"

printf '\n== Deploying prebuilt files to the pinned production site ==\n'
(
  cd "$DEPLOY_CONTEXT"
  "$NPM_BIN" exec --yes --package=netlify-cli@latest -- netlify deploy \
    --site "$SITE_ID" \
    --dir "$NETLIFY_DIST_DIR" \
    --prod \
    --no-build
)

printf '\nProduction deployment command completed.\n'
