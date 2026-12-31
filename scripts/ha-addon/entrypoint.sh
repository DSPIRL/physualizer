#!/bin/sh
set -e
export PYTHONDEVMODE=1
exec /app/dev-image/entrypoint.sh --log-level "$(jq -r '.log_level // "info"' /data/options.json)" --dev-providers-dir /app/physualizer-providers
