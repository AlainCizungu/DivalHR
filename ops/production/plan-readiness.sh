#!/usr/bin/env bash
# OPS-PROD-001: GATED Terraform plan readiness. This is NOT part of the preflight and is never run by
# it. A plan is bound to (1) an explicit approved commit, (2) a ONE-RUN approval reference and (3) the
# SHA-256 of the exact tfvars file, and refuses without all three.
#   PREFLIGHT_REGION=us-east-1 bash ops/production/plan-readiness.sh <terraform.tfvars>
#       offline only: operator inputs, init without a backend, validate. Needs no approval.
#   PREFLIGHT_ALLOW_PLAN=yes PREFLIGHT_REGION=us-east-1 \
#   PREFLIGHT_APPROVED_COMMIT=<40-character sha> PREFLIGHT_PLAN_APPROVAL=<approval reference> \
#   PREFLIGHT_TFVARS_SHA256=<sha256 of the tfvars file> \
#       bash ops/production/plan-readiness.sh <terraform.tfvars>
# The approval reference is consumed before the plan starts (a local ledger under
# preflight-evidence/plan-approvals/), so a second plan needs a new approval; the ledger is a local
# guard, and the written approval of the architecture review remains the authority.
# The work happens in a throw-away copy of the Terraform directory: no backend, no state file, no
# plan file, nothing written to the repository, and the plan is refresh-disabled and lock-free.
# It creates and changes nothing in AWS; it prints only the plan's summary counts.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
TF_SRC="$REPO/infrastructure/production/terraform"
stop() { printf 'STOP: %s\n' "$*" >&2; exit 2; }
notrun() { printf 'NOT RUN: %s\n' "$*"; exit 3; }

VARS="${1:?path of the operator terraform.tfvars}"
REGION="${PREFLIGHT_REGION:?PREFLIGHT_REGION (the explicit operator region) is required}"
[ -f "$VARS" ] || stop "no such tfvars file"
command -v terraform >/dev/null 2>&1 || stop "terraform is not installed"
VARS="$(cd "$(dirname "$VARS")" && pwd)/$(basename "$VARS")"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
sha256_text() {
  if command -v sha256sum >/dev/null 2>&1; then printf '%s' "$1" | sha256sum | cut -d' ' -f1; else printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1; fi
}

# ---- every operator input must exist and be real before anything is planned -------------------
missing=""
need() { missing="${missing:+$missing, }$1"; }
val() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" "$VARS" | head -1; }
case "$(val region)" in "$REGION") ;; *) need "region (must equal $REGION)" ;; esac
zones="$(grep -E '^[[:space:]]*availability_zones[[:space:]]*=' "$VARS" | grep -o '"[^"]*"' | wc -l | tr -d ' ')"
[ "$zones" = 2 ] || need "availability_zones (exactly two)"
case "$(val ami_id)" in ami-*) ;; *) need "ami_id" ;; esac
case "$(val certificate_arn)" in "arn:aws:acm:$REGION:"*) ;; *) need "certificate_arn" ;; esac
grep -Eq '^[[:space:]]*manage_dns[[:space:]]*=[[:space:]]*false' "$VARS" || need "manage_dns = false"
[ -n "$(val alarm_email)" ] || need "alarm_email"
if grep -q 'REPLACE' "$VARS"; then need "a placeholder is still present"; fi
[ -z "$missing" ] || notrun "operator inputs missing: $missing"
VARS_SHA="$(sha256_of "$VARS")"

# ---- the binding of a plan: commit, one-run approval, tfvars checksum -------------------------
if [ "${PREFLIGHT_ALLOW_PLAN:-}" = yes ]; then
  COMMIT="${PREFLIGHT_APPROVED_COMMIT:-}"
  APPROVAL="${PREFLIGHT_PLAN_APPROVAL:-}"
  EXPECT="${PREFLIGHT_TFVARS_SHA256:-}"
  printf '%s' "$COMMIT" | grep -Eq '^[0-9a-f]{40}$' || stop "PREFLIGHT_APPROVED_COMMIT must be the full 40-character approved commit"
  printf '%s' "$APPROVAL" | grep -Eq '^[A-Za-z0-9._#:/-]{6,200}$' || stop "PREFLIGHT_PLAN_APPROVAL must be the approval reference of this one run"
  printf '%s' "$EXPECT" | grep -Eq '^[0-9a-f]{64}$' || stop "PREFLIGHT_TFVARS_SHA256 must be the sha256 of the tfvars file"
  [ "$(git -C "$REPO" rev-parse HEAD 2>/dev/null)" = "$COMMIT" ] || stop "the checkout is not at the approved commit"
  [ -z "$(git -C "$REPO" status --porcelain --untracked-files=no)" ] || stop "tracked files have uncommitted changes; use a clean checkout"
  [ -z "$(git -C "$REPO" status --porcelain --untracked-files=all -- infrastructure/production ops/production)" ] \
    || stop "untracked or modified files exist under the production paths; use a clean checkout"
  git -C "$REPO" merge-base --is-ancestor "$COMMIT" origin/main 2>/dev/null || stop "the approved commit is not on origin/main (git fetch, and approve a merged commit)"
  [ "$VARS_SHA" = "$EXPECT" ] || stop "the tfvars file does not match the approved checksum"
fi

# ---- a throw-away copy: nothing is written to the repository or to any state ------------------
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
(cd "$TF_SRC" && tar --exclude='.terraform' --exclude='*.tfstate*' --exclude='*.tfvars' --exclude='*.tfplan' -cf - .) | (cd "$WORK" && tar -xf -)
cd "$WORK" || stop "cannot enter the working copy"
export TF_IN_AUTOMATION=1 TF_INPUT=0 CHECKPOINT_DISABLE=1
terraform init -backend=false -input=false -lockfile=readonly >/dev/null 2>&1 || stop "terraform init (no backend) failed"
terraform validate >/dev/null 2>&1 || stop "terraform validate failed"
printf 'init (no backend) and validate: PASS\n'
[ "${PREFLIGHT_ALLOW_PLAN:-}" = yes ] || { printf 'plan: NOT RUN (a plan needs the approved commit, a one-run approval and the tfvars checksum)\n'; exit 0; }

# The approval is consumed BEFORE the plan, whatever its outcome: one approval, one run.
LEDGER="$REPO/preflight-evidence/plan-approvals"
mkdir -p "$LEDGER" || stop "cannot create the approval ledger"
APPROVAL_ID="$(sha256_text "$APPROVAL")"
mkdir "$LEDGER/$APPROVAL_ID" 2>/dev/null || stop "this approval reference was already used for a plan; a new approval is required"
printf 'commit %s\ntfvars_sha256 %s\n' "$COMMIT" "$VARS_SHA" > "$LEDGER/$APPROVAL_ID/binding.txt"
[ "$(sha256_of "$VARS")" = "$VARS_SHA" ] || stop "the tfvars file changed during the run"
printf 'plan bound to commit %s, approval %s, tfvars sha256 %s\n' "$COMMIT" "$(printf '%s' "$APPROVAL_ID" | cut -c1-12)" "$VARS_SHA"

out="$(terraform plan -refresh=false -lock=false -input=false -no-color -var-file="$VARS" 2>&1)"
code=$?
[ "$code" = 0 ] || stop "terraform plan failed (exit $code); its output is not shown because it can carry identifiers"
printf '%s\n' "$out" | grep -E '^Plan: [0-9]+ to add, [0-9]+ to change, [0-9]+ to destroy' || stop "no plan summary"
printf '%s\n' "$out" | grep -Eq '^Plan: [0-9]+ to add, 0 to change, 0 to destroy' || stop "the plan changes or destroys existing resources"
find "$WORK" -name '*.tfstate*' -o -name '*.tfplan' | grep -q . && stop "a state or plan file was written"
printf 'plan (refresh disabled, no state, nothing applied): PASS\nNO AWS/DNS/ACM/SES RESOURCE WAS CHANGED\n'
