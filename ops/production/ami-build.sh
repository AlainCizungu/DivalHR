#!/usr/bin/env bash
# OPS-PROD-003: offline validation of the production host image definition. It builds nothing and talks to no cloud.
# The approved build is ops/production/ami_stage.py (state bootstrap -> image build -> production plan).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ami="$root/infrastructure/production/ami"

case "${1:-}" in
  validate)
    command -v packer >/dev/null || { echo "STOP: packer is not installed" >&2; exit 2; }
    packer fmt -check -diff "$ami"
    (cd "$ami" && packer init . && packer validate -syntax-only .)
    echo "ami definition: valid (nothing was built)"
    ;;
  *)
    echo "usage: ami-build.sh validate   (the build is ops/production/ami_stage.py, with its own approval)" >&2
    exit 2
    ;;
esac
