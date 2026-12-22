#!/usr/bin/env bash
set -uo pipefail

# Collect diagnostics from a Workbench container, whether it is running or exited.
# Prints the container output and saves everything under ./logs/.
# Usage: collect-workbench-logs.sh <service>
#
# CI uploads these files as artifacts of a public repo, so don't add anything
# here that could contain the license.

SERVICE="${1:-release}"
CONTAINER="publisher-e2e.workbench-$SERVICE"
OUT="./logs/workbench-$SERVICE-diagnostics"

if ! docker container inspect "$CONTAINER" >/dev/null 2>&1; then
    echo "Container $CONTAINER does not exist, skipping log collection"
    exit 0
fi

mkdir -p "$OUT"

# The tag floats, so record exactly which image this was
IMAGE_ID="$(docker container inspect -f '{{.Image}}' "$CONTAINER")"
{
    docker container inspect -f 'Image: {{.Config.Image}}' "$CONTAINER"
    docker image inspect -f 'Digests: {{json .RepoDigests}}' "$IMAGE_ID"
    docker image inspect -f 'Created: {{.Created}}' "$IMAGE_ID"
    # Includes exit code, OOM status, and recent health check output
    docker container inspect -f 'State: {{json .State}}' "$CONTAINER"
} >"$OUT/container.txt" 2>&1

docker logs --timestamps "$CONTAINER" >"$OUT/docker.log" 2>&1

# Server errors go to rserver.log, not the container output. The full server logs
# are in ./logs/workbench-$SERVICE via a bind mount, but may only be readable by
# root, so read this one through docker.
docker cp "$CONTAINER:/var/log/rstudio/rstudio-server/rserver.log" - 2>/dev/null \
    | tar -xO 2>/dev/null | grep -E ' (WARNING|ERROR) ' >"$OUT/rserver-errors.log"

# These only work while the container is running
if [ "$(docker container inspect -f '{{.State.Running}}' "$CONTAINER")" = "true" ]; then
    docker exec "$CONTAINER" ps auxww >"$OUT/processes.txt" 2>&1
    # Keep only the status and expiration fields: the rest identifies the license
    docker exec "$CONTAINER" /usr/lib/rstudio-server/bin/license-manager status 2>&1 \
        | grep -iE '^(status|expiration|days-left):' >"$OUT/license-status.txt" \
        || echo "No license status reported" >"$OUT/license-status.txt"
fi

for f in container.txt license-status.txt docker.log rserver-errors.log; do
    if [ -f "$OUT/$f" ]; then
        echo "=== $f ==="
        tail -n 100 "$OUT/$f"
    fi
done
echo "Workbench diagnostics saved to $OUT/"
