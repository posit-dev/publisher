#!/usr/bin/env bash
set -euo pipefail

# Start a fresh Workbench container with the Publisher extension installed in
# Positron. Any existing Workbench container is replaced.
#
# Usage: start-workbench.sh [VSIX...]
#   VSIX  Extension(s) to install. Defaults to the newest .vsix in dist/.
#
# Environment (used by docker-compose.yml):
#   WORKBENCH_IMAGE         Image to run
#   WORKBENCH_LICENSE_FILE  Path to the license file
#
# Prints WORKBENCH_URL, WORKBENCH_USER and WORKBENCH_PASSWORD as KEY=value lines
# on stdout. Everything else goes to stderr.

START_TIMEOUT=90 # seconds

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
E2E_DIR="$REPO_ROOT/test/e2e"

log() { echo "$@" >&2; }

if [ $# -eq 0 ]; then
    # shellcheck disable=SC2012
    newest=$(ls -t "$REPO_ROOT"/dist/*.vsix 2>/dev/null | head -n 1 || true)
    if [ -z "$newest" ]; then
        log "ERROR: No .vsix found in $REPO_ROOT/dist. Build one with: just build-publisher"
        exit 1
    fi
    set -- "$newest"
fi
for vsix in "$@"; do
    if [ ! -f "$vsix" ]; then
        log "ERROR: Extension not found: $vsix"
        exit 1
    fi
done

# Compose resolves relative paths against test/e2e, so do the same here
license="${WORKBENCH_LICENSE_FILE:-./licenses/workbench-license.lic}"
if ! (cd "$E2E_DIR" && [ -s "$license" ]); then
    log "ERROR: No Workbench license found at $license (relative to test/e2e)"
    exit 1
fi

compose() { docker compose --project-directory "$E2E_DIR" "$@"; }

log "Starting Workbench..."
if ! compose up -d --force-recreate --wait --wait-timeout "$START_TIMEOUT" workbench >&2; then
    log "ERROR: Workbench did not become healthy within ${START_TIMEOUT}s"
    # CI logs are public, so don't print anything that could identify the license:
    # only these fields of its status, and no INFO lines from the server log
    log "=== License status ==="
    compose exec -T workbench /usr/lib/rstudio-server/bin/license-manager status 2>&1 |
        grep -iE '^(status|expiration|days-left):' >&2 || log "No license status reported"
    log "=== Container logs ==="
    compose logs --no-color --tail 100 workbench >&2 || true
    log "=== Workbench server errors ==="
    # Read from inside the container because the host user may not have permission
    compose exec -T workbench grep -E ' (WARNING|ERROR) ' /var/log/rstudio/rstudio-server/rserver.log |
        tail -n 20 >&2 || true
    exit 1
fi

# The image creates the test user from these variables
user=$(compose exec -T workbench printenv PWB_TESTUSER)
password=$(compose exec -T workbench printenv PWB_TESTUSER_PASSWD)

log "Preparing /content-workspace for $user..."
compose exec -T -e TARGET_USER="$user" workbench bash -c '
    cd /content-workspace
    rm -rf .cache .config .duckdb .ipython .local .positron-server .vscode
    chown -R "$TARGET_USER:" .
' >&2

for vsix in "$@"; do
    name=$(basename "$vsix")
    log "Installing $name..."
    compose cp "$vsix" "workbench:/tmp/$name" >&2
    compose exec -T workbench chmod a+r "/tmp/$name"
    # --login sets HOME, which is where the extension gets installed
    compose exec -T workbench su --login "$user" -c \
        "/usr/lib/rstudio-server/bin/positron-server/bundled/bin/positron-server --install-extension '/tmp/$name' --force" >&2
done

# The installer can exit 0 without installing, so check for the version we expect
version=$(node -p "require('$REPO_ROOT/extensions/vscode/package.json').version")
if ! compose exec -T workbench su --login "$user" -c \
    "ls -d ~/.positron-server/extensions/posit.publisher-$version" >&2; then
    log "ERROR: Publisher $version is not installed. Installed extensions:"
    compose exec -T workbench su --login "$user" -c "ls ~/.positron-server/extensions" >&2 || true
    exit 1
fi

log "Workbench is ready"
echo "WORKBENCH_URL=http://localhost:8787"
echo "WORKBENCH_USER=$user"
echo "WORKBENCH_PASSWORD=$password"
