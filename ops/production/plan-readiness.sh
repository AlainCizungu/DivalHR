#!/usr/bin/env bash
# OPS-PROD-001: GATED Terraform plan readiness. This is NOT part of the preflight and is never run by
# it. Run it only when a later gate explicitly authorizes a plan.
#   PREFLIGHT_REGION=us-east-1 bash ops/production/plan-readiness.sh <terraform.tfvars>
#   PREFLIGHT_ALLOW_PLAN=yes PREFLIGHT_REGION=us-east-1 bash ops/production/plan-readiness.sh <terraform.tfvars>
# Without PREFLIGHT_ALLOW_PLAN=yes only the offline steps run (init without a backend, validate).
# The work happens in a throw-away copy of the Terraform directory: no backend, no state file, no
# plan file, nothing written to the repository, and the plan is refresh-disabled and lock-free.
# It creates and changes nothing in AWS; it prints only the plan's summary counts.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TF_SRC="$HERE/../../infrastructure/production/terraform"
stop() { printf 'STOP: %s\n' "$*" >&2; exit 2; }
notrun() { printf 'NOT RUN: %s\n' "$*"; exit 3; }

VARS="${1:?path of the operator terraform.tfvars}"
REGION="${PREFLIGHT_REGION:?PREFLIGHT_REGION (the explicit operator region) is required}"
[ -f "$VARS" ] || stop "no such tfvars file"
command -v terraform >/dev/null 2>&1 || stop "terraform is not installed"
VARS="$(cd "$(dirname "$VARS")" && pwd)/$(basename "$VARS")"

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

# ---- a throw-away copy: nothing is written to the repository or to any state ------------------
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
(cd "$TF_SRC" && tar --exclude='.terraform' --exclude='*.tfstate*' --exclude='*.tfvars' --exclude='*.tfplan' -cf - .) | (cd "$WORK" && tar -xf -)
cd "$WORK" || stop "cannot enter the working copy"
export TF_IN_AUTOMATION=1 TF_INPUT=0 CHECKPOINT_DISABLE=1
terraform init -backend=false -input=false -lockfile=readonly >/dev/null 2>&1 || stop "terraform init (no backend) failed"
terraform validate >/dev/null 2>&1 || stop "terraform validate failed"
printf 'init (no backend) and validate: PASS\n'
[ "${PREFLIGHT_ALLOW_PLAN:-}" = yes ] || { printf 'plan: NOT RUN (set PREFLIGHT_ALLOW_PLAN=yes only when a gate authorizes it)\n'; exit 0; }

out="$(terraform plan -refresh=false -lock=false -input=false -no-color -var-file="$VARS" 2>&1)"
code=$?
[ "$code" = 0 ] || stop "terraform plan failed (exit $code); its output is not shown because it can carry identifiers"
printf '%s\n' "$out" | grep -E '^Plan: [0-9]+ to add, [0-9]+ to change, [0-9]+ to destroy' || stop "no plan summary"
printf '%s\n' "$out" | grep -Eq '^Plan: [0-9]+ to add, 0 to change, 0 to destroy' || stop "the plan changes or destroys existing resources"
find "$WORK" -name '*.tfstate*' -o -name '*.tfplan' | grep -q . && stop "a state or plan file was written"
printf 'plan (refresh disabled, no state, nothing applied): PASS\nNO AWS/DNS/ACM/SES RESOURCE WAS CHANGED\n'
