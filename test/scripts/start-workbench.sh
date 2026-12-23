#!/usr/bin/env bash
set -euo pipefail

# Start a fresh Workbench container with the newest Publisher .vsix from dist/
# installed in Positron. Any existing Workbench container is replaced.
#
# Environment (used by docker-compose.yml):
#   WORKBENCH_IMAGE         Image to run
#   WORKBENCH_LICENSE_FILE  Path to the license file, absolute or relative to test/e2e
#
# Prints WORKBENCH_URL, WORKBENCH_USER and WORKBENCH_PASSWORD as KEY=value lines
# on stdout. Everything else goes to stderr.

START_TIMEOUT=90 # seconds

cd "$(dirname "${BASH_SOURCE[0]}")/../e2e"

log() { echo "$@" >&2; }

# shellcheck disable=SC2012
vsix=$(ls -t ../../dist/*.vsix 2>/dev/null | head -n 1 || true)
if [ -z "$vsix" ]; then
    log "ERROR: No .vsix found in dist/. Build one with: just build-publisher"
    exit 1
fi

license="${WORKBENCH_LICENSE_FILE:-./licenses/workbench-license.lic}"
if ! [ -f "$license" ] || ! [ -s "$license" ]; then
    log "ERROR: No Workbench license found at $license (relative to test/e2e)"
    exit 1
fi
# Compose treats a relative path without a leading ./ as a volume name
WORKBENCH_LICENSE_FILE=$(realpath "$license")
export WORKBENCH_LICENSE_FILE

collect_logs_on_failure() {
    if [ $? -ne 0 ]; then
        log "ERROR: Workbench setup failed, collecting logs..."
        ../scripts/collect-workbench-logs.sh >&2 || true
    fi
}
trap collect_logs_on_failure EXIT

log "Starting Workbench..."
docker compose up -d --force-recreate --wait --wait-timeout "$START_TIMEOUT" workbench >&2

# The image creates the test user from these variables
user=$(docker compose exec -T workbench printenv PWB_TESTUSER)
password=$(docker compose exec -T workbench printenv PWB_TESTUSER_PASSWD)

log "Preparing /content-workspace for $user..."
docker compose exec -T -e TARGET_USER="$user" workbench bash -ec '
    cd /content-workspace
    rm -rf .cache .config .duckdb .ipython .local .positron-server .vscode
    chown -R "$TARGET_USER:" .
' >&2

log "Installing $(basename "$vsix")..."
docker compose cp "$vsix" workbench:/tmp/publisher.vsix >&2
docker compose exec -T workbench chmod a+r /tmp/publisher.vsix
# --login sets HOME, which is where the extension gets installed
docker compose exec -T workbench su --login "$user" -c \
    "/usr/lib/rstudio-server/bin/positron-server/bundled/bin/positron-server --install-extension /tmp/publisher.vsix --force" >&2

# The installer can exit 0 without installing, so check for the version we expect
version=$(node -p "require('../../extensions/vscode/package.json').version")
if ! docker compose exec -T workbench su --login "$user" -c \
    "ls -d ~/.positron-server/extensions/posit.publisher-$version" >&2; then
    log "ERROR: Publisher $version is not installed. Installed extensions:"
    docker compose exec -T workbench su --login "$user" -c "ls ~/.positron-server/extensions" >&2 || true
    exit 1
fi

log "Workbench is ready"
echo "WORKBENCH_URL=http://localhost:8787"
echo "WORKBENCH_USER=$user"
echo "WORKBENCH_PASSWORD=$password"
