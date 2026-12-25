#!/usr/bin/env python3
"""LAUNCH-003 (Issue #242): aligns the persistent test realm with the sign-in theme and the
password-reset flow that PRs #246, #248 and #250 shipped.

    keycloak_realm_align.py <admin base url> <secrets dir> [--realm NAME] [--stop-before-bind | --rollback]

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
3. password reset is allowed (the reset e-mail goes to the test environment's mail catcher);
4. a recovery link lives 900 seconds (`actionTokenGeneratedByUserLifespan`);
5. the realm's French and English texts include the one generic sign-in failure message
   (`divalhrSignInFailed`) that the theme shows. Each text is added to the locale's existing
   messages, which are read first and written back unchanged apart from that one key;
6. the realm's customer-facing name is plain `DivalHR`;
7. login and reset events go to the log through the `divalhr-security-events` listener, which
   replaces `jboss-logging` (that one logs attempted e-mail addresses, exact client IPs and
   authorization code IDs), and the stored login-event table is off. The listener must be installed
   (the image carries it): the script checks the server info before its first write, even when
   the realm is already aligned, and otherwise stops, so monitoring is never silenced. Other listeners are kept. Stored events are not deleted; they age
   out at the realm's expiry.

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

Keycloak lists the executions of a flow flattened: a sub-flow's own steps follow its row with a
greater `level`. Only the rows of level 0 are the flow's own steps; the sub-flow's steps are the
rows of the next level that follow it. The realm's actively bound reset flow is always the one
read and verified, whatever its alias (the built-in one, or the copy this script makes).

Options (the deployment passes none; they exist for the isolated-realm rehearsal and the operator):
  --realm NAME         the realm to align (default divalhr-test)
  --stop-before-bind   create, align and verify the copy, then stop: nothing is bound or enabled,
                       and no setting or message is written
  --rollback           bind the realm back to the built-in `reset credentials` flow and turn
                       password reset off (the theme, the lifetime and the messages are left, they
                       are inert without the flow); the aligned copy is kept
"""

import os
import sys
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from keycloak_admin_setup import call, fail, read_env, token_for_retrying  # noqa: E402

DEFAULT_REALM = "divalhr-test"
THEME = "divalhr"
# What customers see in the page header and the browser title (and the realm name inside e-mail
# texts). Environment isolation lives in the realm name, the stack and its guards, never in
# customer-facing wording. The SMTP sender display name is NOT aligned here: that would mean
# rewriting the realm's SMTP settings object, which this script never touches.
DISPLAY_NAME = "DivalHR"
# LAUNCH-003 event-log privacy: the stock listener logs attempted e-mail addresses, exact client IPs and
# authorization code IDs; the DivalHR listener (in the provisioning extension JAR) logs none of them.
EVENT_LISTENER = "divalhr-security-events"
STOCK_LISTENER = "jboss-logging"
ORIGINAL_FLOW = "reset credentials"
ALIGNED_FLOW = "divalhr reset credentials"
FIRST_STEPS = ["reset-credentials-choose-user", "reset-credential-email", "reset-password"]
GUARD = "conditional-user-configured"
OTP_STEP = "auth-otp-form"
OLD_STEP = "reset-otp"
UPDATED = (200, 202, 204)
LIFESPAN = 900
SIGN_IN_FAILED_KEY = "divalhrSignInFailed"
# The generic failure text of the dev realm and of the hr-dev template (a test keeps them equal).
SIGN_IN_FAILED = {
    "en": "Sign-in failed. Check your details and try again.",
    "fr": "Connexion impossible. Vérifiez vos informations et réessayez.",
}


def listener_installed(realm, token):
    """True when the running Keycloak provides the DivalHR event listener (server info)."""
    root = realm.split("/admin/realms/")[0]
    status, info, _ = call("GET", f"{root}/admin/serverinfo", token)
    if status != 200 or not isinstance(info, dict):
        return False
    providers = ((info.get("providers") or {}).get("eventsListener") or {}).get("providers") or {}
    return EVENT_LISTENER in providers


def aligned_listeners(current):
    """The realm's listeners with the stock one replaced by the DivalHR one; others stay, in order."""
    listeners = [name for name in (current or []) if name != STOCK_LISTENER]
    if EVENT_LISTENER not in listeners:
        listeners.append(EVENT_LISTENER)
    return listeners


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


def level_of(row):
    return row.get("level") or 0


def own_rows(rows):
    """The flow's own steps: level 0 of the flattened list (a sub-flow's steps are deeper)."""
    return [row for row in rows if level_of(row) == 0]


def children_of(rows, sub):
    """The direct steps of a sub-flow row inside the flattened list of its parent flow."""
    at = next((i for i, row in enumerate(rows) if row.get("id") == sub.get("id")), None)
    if at is None:
        return []
    found = []
    for row in rows[at + 1 :]:
        if level_of(row) <= level_of(sub):
            break
        if level_of(row) == level_of(sub) + 1:
            found.append(row)
    return found


def split(alias, rows):
    """The three fixed steps and the one second-factor sub-flow of a reset flow, or STOP."""
    top = own_rows(rows)
    steps = [row for row in top if not row.get("authenticationFlow")]
    subs = [row for row in top if row.get("authenticationFlow")]
    if [row.get("providerId") for row in steps] != FIRST_STEPS or len(subs) != 1:
        fail(f"the flow '{alias}' has an unexpected shape; an operator must look")
    return steps, subs[0]


def is_aligned(realm, token, alias):
    rows = rows_of(realm, token, alias)
    steps, sub = split(alias, rows)
    if any(row.get("requirement") != "REQUIRED" for row in steps) or sub.get("requirement") != "CONDITIONAL":
        return False
    inner = children_of(rows, sub)
    return [(row.get("providerId"), row.get("requirement")) for row in inner] == [
        (GUARD, "REQUIRED"),
        (OTP_STEP, "REQUIRED"),
    ]


def check_inner_shape(realm, token, alias):
    """STOP before anything is created when the second-factor sub-flow is not one we know."""
    rows = rows_of(realm, token, alias)
    _, sub = split(alias, rows)
    providers = [row.get("providerId") for row in children_of(rows, sub)]
    if GUARD not in providers or [p for p in providers if p not in (GUARD, OTP_STEP, OLD_STEP)]:
        fail(f"the flow '{sub['displayName']}' has an unexpected shape; an operator must look")


def align_copy(realm, token, alias):
    rows = rows_of(realm, token, alias)
    steps, sub = split(alias, rows)
    for row in steps:
        if row.get("requirement") != "REQUIRED":
            set_requirement(realm, token, alias, row, "REQUIRED")
    if sub.get("requirement") != "CONDITIONAL":
        set_requirement(realm, token, alias, sub, "CONDITIONAL")
        print("reset flow copy: second-factor sub-flow set CONDITIONAL")
    inner_alias = sub["displayName"]
    inner = children_of(rows, sub)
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
        rows = rows_of(realm, token, alias)
        inner = children_of(rows, split(alias, rows)[1])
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
    if bound == ALIGNED_FLOW:
        fail(f"'{ALIGNED_FLOW}' is the flow in use and is not as expected; not editing it in place")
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


def ensure_texts(realm, token):
    """Adds the generic sign-in failure text to each locale without touching its other messages."""
    for locale, text in SIGN_IN_FAILED.items():
        status, current, _ = call("GET", f"{realm}/localization/{locale}", token)
        if status != 200 or not isinstance(current, dict):
            fail(f"reading the {locale} messages returned {status}")
        if current.get(SIGN_IN_FAILED_KEY) == text:
            print(f"sign-in message {locale}: present")
            continue
        merged = dict(current)
        merged[SIGN_IN_FAILED_KEY] = text
        status, _, _ = call("POST", f"{realm}/localization/{locale}", token, body=merged)
        if status != 204:
            fail(f"saving the {locale} messages returned {status}")
        status, after, _ = call("GET", f"{realm}/localization/{locale}", token)
        if status != 200 or after != merged:
            fail(f"the {locale} messages are not exactly the previous ones plus the sign-in message")
        print(f"sign-in message {locale}: set")


def parse_args(argv):
    """<base> <secrets> [--realm NAME] [--stop-before-bind | --rollback]; STOP on anything else."""
    positional, realm, stop, rollback = [], DEFAULT_REALM, False, False
    args = list(argv)
    while args:
        arg = args.pop(0)
        if arg == "--realm" and args:
            realm = args.pop(0)
        elif arg == "--stop-before-bind":
            stop = True
        elif arg == "--rollback":
            rollback = True
        elif arg.startswith("--"):
            fail(f"unknown option {arg}")
        else:
            positional.append(arg)
    if len(positional) != 2 or (stop and rollback) or not realm:
        fail(
            "usage: keycloak_realm_align.py <admin base url> <secrets dir>"
            " [--realm NAME] [--stop-before-bind | --rollback]"
        )
    return positional[0].rstrip("/"), positional[1], realm, stop, rollback


def roll_back(realm, token):
    """Bind the realm back to the built-in flow and turn password reset off, in one write."""
    status, current, _ = call("GET", realm, token)
    if status != 200 or not isinstance(current, dict):
        fail(f"reading the realm returned {status}")
    wanted = {}
    if current.get("resetCredentialsFlow") != ORIGINAL_FLOW:
        wanted["resetCredentialsFlow"] = ORIGINAL_FLOW
    if current.get("resetPasswordAllowed") is not False:
        wanted["resetPasswordAllowed"] = False
    if not wanted:
        print("rollback: nothing to do")
        return
    status, _, _ = call("PUT", realm, token, body=wanted)
    if status != 204:
        fail(f"rolling the realm back returned {status}")
    status, final, _ = call("GET", realm, token)
    if status != 200 or final.get("resetCredentialsFlow") != ORIGINAL_FLOW or final.get("resetPasswordAllowed") is not False:
        fail("the realm was not rolled back")
    print("rollback: reset flow bound to the built-in flow, reset by e-mail off")


def main() -> None:
    base, secrets_dir, name, stop_before_bind, rollback = parse_args(sys.argv[1:])
    env_file = os.path.join(secrets_dir, "ops", "kc-admin.env")
    if not os.path.exists(env_file):
        fail("no kc-admin.env: run keycloak-admin-setup.sh first")
    values = read_env(env_file)
    token = token_for_retrying(base, values.get("KC_ADMIN_USER", ""), values.get("KC_ADMIN_PASSWORD", ""))
    if not token:
        fail("the permanent operator cannot sign in")
    realm = f"{base}/admin/realms/{name}"
    if rollback:
        roll_back(realm, token)
        return

    status, current, _ = call("GET", realm, token)
    if status != 200 or not isinstance(current, dict) or not current.get("resetCredentialsFlow"):
        fail(f"reading the realm returned {status}")
    # Before any write, and whether or not the realm already lists it: a realm that names a listener
    # the running server lacks logs nothing at all, and the image that carries it must come first.
    if not listener_installed(realm, token):
        fail(
            f"the running Keycloak does not provide the '{EVENT_LISTENER}' event listener; "
            "deploy the image that carries it first, then run this again (nothing was changed)"
        )
    flow = ensure_flow(realm, token, current["resetCredentialsFlow"])
    if stop_before_bind:
        print("stopped before binding: the verified flow is not bound and reset by e-mail is unchanged")
        return

    # The messages are inert text, so they go in before the write that turns password reset on.
    ensure_texts(realm, token)

    # One write binds the aligned flow and the settings that depend on it, so password reset
    # is never allowed while the bound flow lacks the second factor. Only differing fields are sent.
    wanted = {}
    if current.get("resetCredentialsFlow") != flow:
        wanted["resetCredentialsFlow"] = flow
    if current.get("loginTheme") != THEME:
        wanted["loginTheme"] = THEME
    if current.get("displayName") != DISPLAY_NAME:
        wanted["displayName"] = DISPLAY_NAME
    if current.get("displayNameHtml"):
        wanted["displayNameHtml"] = ""
    listeners = aligned_listeners(current.get("eventsListeners"))
    if listeners != (current.get("eventsListeners") or []) or current.get("eventsEnabled") is not False:
        wanted["eventsListeners"] = listeners
        wanted["eventsEnabled"] = False
    if current.get("resetPasswordAllowed") is not True:
        wanted["resetPasswordAllowed"] = True
    if current.get("actionTokenGeneratedByUserLifespan") != LIFESPAN:
        wanted["actionTokenGeneratedByUserLifespan"] = LIFESPAN
    if wanted:
        status, _, _ = call("PUT", realm, token, body=wanted)
        if status != 204:
            fail(f"updating the realm settings returned {status}")
        print("realm settings: " + ", ".join(sorted(wanted)) + " set")
    else:
        print("realm settings: present")

    # The realm's actively bound flow, whatever its alias, is what is verified.
    status, final, _ = call("GET", realm, token)
    if (
        status != 200
        or final.get("loginTheme") != THEME
        or final.get("displayName") != DISPLAY_NAME
        or EVENT_LISTENER not in (final.get("eventsListeners") or [])
        or STOCK_LISTENER in (final.get("eventsListeners") or [])
        or final.get("eventsEnabled") is not False
        or final.get("displayNameHtml")
        or final.get("resetPasswordAllowed") is not True
        or final.get("actionTokenGeneratedByUserLifespan") != LIFESPAN
        or not is_aligned(realm, token, final.get("resetCredentialsFlow", ""))
    ):
        fail("the realm does not end with the theme, the customer-facing name, the privacy-safe event listener, password reset, the recovery-link lifetime and the second factor on reset")
    print("reset second factor: verified")


if __name__ == "__main__":
    main()
