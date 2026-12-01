#!/usr/bin/env bash
# OPS-PROD-003: the gated entry point of the production host image build (host-preparation stage).
# `validate` is offline. `build` requires the written host-preparation approval of this one run and the approved commit;
# it builds nothing otherwise. The image is never published, shared or copied to another account or region.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ami="$root/infrastructure/production/ami"
command="${1:-}"

case "$command" in
  validate)
    command -v packer >/dev/null || { echo "STOP: packer is not installed" >&2; exit 2; }
    packer fmt -check -diff "$ami"
    (cd "$ami" && packer init . && packer validate -syntax-only .)
    echo "ami definition: valid (nothing was built)"
    ;;
  build)
    : "${APPROVAL:?STOP: APPROVAL (the written host-preparation approval reference) is required}"
    : "${COMMIT:?STOP: COMMIT (the full approved commit) is required}"
    [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "STOP: COMMIT must be 40 hex characters" >&2; exit 2; }
    [[ "$(git -C "$root" rev-parse HEAD)" == "$COMMIT" ]] || { echo "STOP: the checkout is not at the approved commit" >&2; exit 2; }
    git -C "$root" merge-base --is-ancestor "$COMMIT" origin/main || { echo "STOP: the commit is not on origin/main" >&2; exit 2; }
    [[ -z "$(git -C "$root" status --porcelain --untracked-files=all -- infrastructure ops)" ]] || { echo "STOP: the production paths are not clean" >&2; exit 2; }
    [[ -n "${PKR_VAR_FILE:-}" && -f "$PKR_VAR_FILE" ]] || { echo "STOP: PKR_VAR_FILE (a local variables file with the reviewed ids) is required" >&2; exit 2; }
    grep -q 'REPLACE_ME' "$ami/provision-manifest.env" && { echo "STOP: the artefact manifest is not fully pinned" >&2; exit 2; }
    ledger="$root/ami-evidence/.approvals"
    mkdir -p "$ledger"
    marker="$ledger/$(printf '%s' "ami:$APPROVAL" | sha256sum | cut -d' ' -f1)"
    mkdir "$marker" 2>/dev/null || { echo "STOP: this approval was already used; a new approval is required" >&2; exit 2; }
    (cd "$ami" && packer init . && packer build -var-file="$PKR_VAR_FILE" -var "source_commit=$COMMIT" .)
    ;;
  *)
    echo "usage: ami-build.sh validate | build   (build needs APPROVAL, COMMIT and PKR_VAR_FILE)" >&2
    exit 2
    ;;
esac
