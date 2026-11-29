#!/usr/bin/env bash
# OPS-PROD-002: operator entry point for production DNS, ACM and SES identity (see dns-email.py).
#   bash ops/production/dns-email.sh inspect --region us-east-1 --commit <approved commit>
# Runs on the operator's workstation with the operator's own AWS CLI credentials, from a clean
# checkout of the exact approved merged commit. Exact write allow-list; no registrar automation.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
command -v python3 >/dev/null 2>&1 || { printf 'STOP: python3 is required\n' >&2; exit 2; }
exec python3 "$HERE/dns-email.py" "$@"
