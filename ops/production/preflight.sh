#!/usr/bin/env bash
# OPS-PROD-001: operator entry point of the READ-ONLY production preflight (see preflight.py).
#   bash ops/production/preflight.sh run --region us-east-1 --ami-id <candidate> --sender-domain <domain>
#   bash ops/production/preflight.sh verify preflight-evidence/<run>
# Runs on the operator's workstation with the operator's own AWS CLI credentials. It creates,
# changes and deletes nothing: only describe, list and get calls on an allow-list, and TXT lookups.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
command -v python3 >/dev/null 2>&1 || { printf 'STOP: python3 is required\n' >&2; exit 2; }
exec python3 "$HERE/preflight.py" "$@"
