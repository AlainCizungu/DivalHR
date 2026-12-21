#!/usr/bin/env bash
# LAUNCH-003 (Issue #242): aligns the persistent test realm with the DivalHR sign-in theme and the
# password-reset flow that keeps the second factor. Idempotent; called by remote-deploy.sh after
# every start, after keycloak-admin-setup.sh (it signs in as the permanent operator).
#
#   sudo ops/hr-dev/keycloak-realm-align.sh              align (the deployment passes no option)
#   sudo ops/hr-dev/keycloak-realm-align.sh --rollback   bind the built-in reset flow again and
#                                                        turn password reset off (operator action)
#
# Talks only to the operator site on the instance's loopback. Touches no user. Prints step names only.
set -u
. "$(dirname "$0")/lib.sh"
hr_require_root
divalhr_lock "keycloak-realm-align" || exit $?
python3 "$HR_DEV_OPS/keycloak_realm_align.py" "http://localhost:$HR_DEV_ADMIN_PORT/identity" \
  "$HR_DEV_DATA/secrets" "$@"
