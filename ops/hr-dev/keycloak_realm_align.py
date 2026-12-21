#!/usr/bin/env python3
"""LAUNCH-003 (Issue #242): aligns the persistent test realm with the sign-in theme and the
password-reset flow that PRs #246, #248 and #250 shipped.

    keycloak_realm_align.py <admin base url> <secrets dir>

Run by keycloak-realm-align.sh on the instance, through the operator site on the instance's
loopback, never through the public origin. A realm is imported only on Keycloak's first start, so
an existing environment cannot gain these settings from the template; they are ensured here,
idempotently, on every deployment. The end state is:

1. the realm's reset flow runs: choose user, reset e-mail, new password, then a CONDITIONAL
   sub-flow that holds `conditional-user-configured` and `auth-otp-form` (both REQUIRED), so a
   user who has an authenticator must enter the current code after choosing the new password.
   Keycloak's own `reset-otp` step re-enrolled the authenticator and so was a way around the
   second factor;
2. the login theme is `divalhr` (static files in the Keycloak image, extends keycloak.v2);
3. password reset is allowed (the reset e-mail goes to the test environment's mail catcher).

Keycloak refuses to add or remove steps in a built-in flow, which is what the imported flows are.
So when the bound reset flow is not already aligned, the script copies it to a flow of its own
(`divalhr reset credentials`), aligns the copy, verifies it, and only then binds the realm to it
together with the other two settings. Password reset is therefore never allowed while the bound
flow lacks the second factor. The original flow is left as it was: binding the realm back to
`reset credentials` is the rollback. An existing aligned flow (a fresh import of the current
template) is left alone and nothing is written.

It never reads, creates, changes or deletes a user, credential, session or client, and it never
prints a secret, token or personal value: step names only. If a flow has an unexpected shape it
stops and changes nothing further, so an operator decides.
"""

import os
import sys
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from keycloak_admin_setup import call, fail, read_env, token_for_retrying  # noqa: E402

REALM = "divalhr-test"
THEME = "divalhr"
ALIGNED_FLOW = "divalhr reset credentials"
FIRST_STEPS = ["reset-credentials-choose-user", "reset-credential-email", "reset-password"]
GUARD = "conditional-user-configured"
OTP_STEP = "auth-otp-form"
OLD_STEP = "reset-otp"
UPDATED = (200, 202, 204)


def quote(alias):
    return urllib.parse.quote(alias, safe="")


def rows_of(realm, token, alias):
    status, found, _ = call("GET", f"{realm}/authentication/flows/{quote(alias)}/executions", token)
    if status != 200 or not isinstance(found, list):
        fail(f"reading the flow '{alias}' returned {status}")
    return found


def set_requirement(realm, token, alias, row, requirement):
    status, _, _ = call(
        "PUT",
        f"{realm}/authentication/flows/{quote(alias)}/executions",
        token,
        body={**row, "requirement": requirement},
    )
    if status not in UPDATED:
        fail(f"setting a requirement in '{alias}' returned {status}")


def split(alias, rows):
    """The three fixed steps and the one second-factor sub-flow of a reset flow, or STOP."""
    steps = [row for row in rows if not row.get("authenticationFlow")]
    subs = [row for row in rows if row.get("authenticationFlow")]
    if [row.get("providerId") for row in steps] != FIRST_STEPS or len(subs) != 1:
        fail(f"the flow '{alias}' has an unexpected shape; an operator must look")
    return steps, subs[0]


def is_aligned(realm, token, alias):
    steps, sub = split(alias, rows_of(realm, token, alias))
    if any(row.get("requirement") != "REQUIRED" for row in steps) or sub.get("requirement") != "CONDITIONAL":
        return False
    inner = rows_of(realm, token, sub["displayName"])
    return [(row.get("providerId"), row.get("requirement")) for row in inner] == [
        (GUARD, "REQUIRED"),
        (OTP_STEP, "REQUIRED"),
    ]


def check_inner_shape(realm, token, alias):
    """STOP before anything is created when the second-factor sub-flow is not one we know."""
    _, sub = split(alias, rows_of(realm, token, alias))
    providers = [row.get("providerId") for row in rows_of(realm, token, sub["displayName"])]
    if GUARD not in providers or [p for p in providers if p not in (GUARD, OTP_STEP, OLD_STEP)]:
        fail(f"the flow '{sub['displayName']}' has an unexpected shape; an operator must look")


def align_copy(realm, token, alias):
    steps, sub = split(alias, rows_of(realm, token, alias))
    for row in steps:
        if row.get("requirement") != "REQUIRED":
            set_requirement(realm, token, alias, row, "REQUIRED")
    if sub.get("requirement") != "CONDITIONAL":
        set_requirement(realm, token, alias, sub, "CONDITIONAL")
        print("reset flow copy: second-factor sub-flow set CONDITIONAL")
    inner_alias = sub["displayName"]
    inner = rows_of(realm, token, inner_alias)
    print("reset OTP flow before: " + ", ".join(f"{row.get('providerId')}={row.get('requirement')}" for row in inner))
    providers = [row.get("providerId") for row in inner]
    if GUARD not in providers or [p for p in providers if p not in (GUARD, OTP_STEP, OLD_STEP)]:
        fail(f"the flow '{inner_alias}' has an unexpected shape; an operator must look")

    if OTP_STEP not in providers:
        status, _, _ = call(
            "POST",
            f"{realm}/authentication/flows/{quote(inner_alias)}/executions/execution",
            token,
            body={"provider": OTP_STEP},
        )
        if status != 201:
            fail(f"adding the code step returned {status}")
        print("code step: added")
        inner = rows_of(realm, token, inner_alias)
    else:
        print("code step: present")
    for row in inner:
        if row.get("providerId") in (GUARD, OTP_STEP) and row.get("requirement") != "REQUIRED":
            set_requirement(realm, token, inner_alias, row, "REQUIRED")
            print(f"{row.get('providerId')}: set REQUIRED")
    for row in inner:
        if row.get("providerId") == OLD_STEP:
            status, _, _ = call("DELETE", f"{realm}/authentication/executions/{row['id']}", token)
            if status != 204:
                fail(f"removing the {OLD_STEP} step returned {status}")
            print(f"{OLD_STEP} step: removed")


def ensure_flow(realm, token, bound):
    """Returns the alias of an aligned reset flow, creating and aligning the copy when needed."""
    if is_aligned(realm, token, bound):
        print("reset flow: present")
        return bound
    check_inner_shape(realm, token, bound)
    status, flows, _ = call("GET", f"{realm}/authentication/flows", token)
    if status != 200 or not isinstance(flows, list):
        fail(f"listing the flows returned {status}")
    if ALIGNED_FLOW not in [flow.get("alias") for flow in flows]:
        status, _, _ = call(
            "POST", f"{realm}/authentication/flows/{quote(bound)}/copy", token, body={"newName": ALIGNED_FLOW}
        )
        if status != 201:
            fail(f"copying the reset flow returned {status}")
        print("reset flow copy: created")
    else:
        print("reset flow copy: present")
    align_copy(realm, token, ALIGNED_FLOW)
    if not is_aligned(realm, token, ALIGNED_FLOW):
        fail("the copied reset flow is not exactly: three steps, then a conditional user-configured and code step")
    return ALIGNED_FLOW


def main() -> None:
    if len(sys.argv) != 3:
        fail("usage: keycloak_realm_align.py <admin base url> <secrets dir>")
    base = sys.argv[1].rstrip("/")
    env_file = os.path.join(sys.argv[2], "ops", "kc-admin.env")
    if not os.path.exists(env_file):
        fail("no kc-admin.env: run keycloak-admin-setup.sh first")
    values = read_env(env_file)
    token = token_for_retrying(base, values.get("KC_ADMIN_USER", ""), values.get("KC_ADMIN_PASSWORD", ""))
    if not token:
        fail("the permanent operator cannot sign in")
    realm = f"{base}/admin/realms/{REALM}"

    status, current, _ = call("GET", realm, token)
    if status != 200 or not isinstance(current, dict) or not current.get("resetCredentialsFlow"):
        fail(f"reading the realm returned {status}")
    flow = ensure_flow(realm, token, current["resetCredentialsFlow"])

    # One write binds the aligned flow and the two settings that depend on it, so password reset
    # is never allowed while the bound flow lacks the second factor. Only differing fields are sent.
    wanted = {}
    if current.get("resetCredentialsFlow") != flow:
        wanted["resetCredentialsFlow"] = flow
    if current.get("loginTheme") != THEME:
        wanted["loginTheme"] = THEME
    if current.get("resetPasswordAllowed") is not True:
        wanted["resetPasswordAllowed"] = True
    if wanted:
        status, _, _ = call("PUT", realm, token, body=wanted)
        if status != 204:
            fail(f"updating the realm settings returned {status}")
        print("realm settings: " + ", ".join(sorted(wanted)) + " set")
    else:
        print("realm settings: present")

    status, final, _ = call("GET", realm, token)
    if (
        status != 200
        or final.get("loginTheme") != THEME
        or final.get("resetPasswordAllowed") is not True
        or not is_aligned(realm, token, final.get("resetCredentialsFlow", ""))
    ):
        fail("the realm does not end with the theme, password reset and the second factor on reset")
    print("reset second factor: verified")


if __name__ == "__main__":
    main()
