#!/usr/bin/env bash
set -euo pipefail

# Copy Positron logs from the Workbench container to test/e2e/logs/positron

cd "$(dirname "${BASH_SOURCE[0]}")/../e2e"

if ! user=$(docker compose exec -T workbench printenv PWB_TESTUSER); then
    echo "Workbench is not running, skipping log extraction"
    exit 0
fi

mkdir -p ./logs/positron
if docker compose cp "workbench:/home/$user/.local/state/positron/logs/." ./logs/positron/; then
    echo "Positron logs extracted to test/e2e/logs/positron/"
else
    echo "No Positron logs found in container"
fi
