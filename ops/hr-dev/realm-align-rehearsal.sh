#!/usr/bin/env bash
# LAUNCH-003 (R253-2): rehearses the upgrade of a legacy hr-dev realm to the aligned one on the
# rehearsal's throw-away Keycloak, in two isolated realms of its own (realm_align_rehearsal.py).
# Called by rehearse.sh only; it refuses to run anywhere else and never touches a live realm.
#
#   sudo HR_DEV_REHEARSAL=1 ... ops/hr-dev/realm-align-rehearsal.sh   (through rehearse.sh)
set -u
. "$(dirname "$0")/lib.sh"
hr_require_root
[ "${HR_DEV_REHEARSAL:-}" = "1" ] || hr_die "realm-align-rehearsal.sh runs only inside the rehearsal"
divalhr_lock "realm-align-rehearsal" || exit $?
python3 "$HR_DEV_OPS/realm_align_rehearsal.py" "http://localhost:$HR_DEV_ADMIN_PORT/identity" \
  "$HR_DEV_DATA/secrets"
