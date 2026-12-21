#!/usr/bin/env python3
"""LAUNCH-003 (R253-2): proves the legacy-to-aligned realm migration on a real Keycloak.

    HR_DEV_REHEARSAL=1 realm_align_rehearsal.py <admin base url> <secrets dir>

The persistent hr-dev realm was imported from the template as it was before LAUNCH-003: built-in
reset flows with `reset-otp`, no login theme, password reset off. `keycloak_realm_align.py` brings
such a realm up to date. This script rehearses exactly that upgrade, on a Keycloak that is thrown
away afterwards (the AWS rehearsal stack, or the development stack in CI), and never on a live
environment: it refuses to run without HR_DEV_REHEARSAL=1 or against a non-loopback address, and it
creates, changes and deletes only two realms of its own, `divalhr-align-rehearsal-ok` and
`divalhr-align-rehearsal-stop`. No other realm is read for change.

The legacy realm is imported from the committed copy of the old template
(rehearsal/realm-divalhr-test-legacy.json), so its flows are built-in exactly as in production use,
and it gets two synthetic users, one of them with an authenticator. It then proves:

1. the verified copy of the reset flow exists, while nothing is bound or enabled yet (the
   `--stop-before-bind` stage);
2. the full run binds the verified copy, enables password reset and sets the theme;
3. every user, credential and authenticator is identical before and after (ids and creation dates);
4. the original flows are preserved row for row;
5. a second run changes nothing (every flow, every setting, every user);
6. a realm whose flow has an unexpected shape stops with nothing written;
7. `--rollback` returns the realm to the previous safe binding with password reset off, and
   aligning again restores the aligned state without a second copy.

Prints PASS/FAIL lines naming checks only: never a password, secret, token or personal value.
"""

import base64
import json
import os
import secrets
import subprocess
import sys
import time
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from keycloak_admin_setup import call, fail, read_env, token_for_retrying  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
ALIGN = os.path.join(HERE, "keycloak_realm_align.py")
LEGACY = os.path.join(HERE, "rehearsal", "realm-divalhr-test-legacy.json")
OK_REALM = "divalhr-align-rehearsal-ok"
STOP_REALM = "divalhr-align-rehearsal-stop"
ORIGINAL_FLOWS = ["reset credentials", "Reset - Conditional OTP"]
ALIGNED_FLOW = "divalhr reset credentials"
FIRST_STEPS = ["reset-credentials-choose-user", "reset-credential-email", "reset-password"]
SETTINGS = [
    "loginTheme", "resetPasswordAllowed", "resetCredentialsFlow", "browserFlow", "registrationFlow",
    "directGrantFlow", "clientAuthenticationFlow", "dockerAuthenticationFlow", "firstBrokerLoginFlow",
    "passwordPolicy", "bruteForceProtected", "sslRequired", "enabled", "internationalizationEnabled",
    "defaultLocale", "supportedLocales", "eventsEnabled", "otpPolicyType", "otpPolicyDigits",
    "otpPolicyPeriod", "otpPolicyAlgorithm", "loginWithEmailAllowed", "registrationAllowed",
]
FAILURES = []


def check(condition, label):
    print(("PASS " if condition else "FAIL ") + label, flush=True)
    if not condition:
        FAILURES.append(label)
    return condition


def quote(value):
    return urllib.parse.quote(value, safe="")


class Keycloak:
    def __init__(self, base, secrets_dir):
        env = os.path.join(secrets_dir, "ops", "kc-admin.env")
        if not os.path.exists(env):
            fail("no kc-admin.env in the secrets directory")
        values = read_env(env)
        self.base = base
        self.user = values.get("KC_ADMIN_USER", "")
        self.password = values.get("KC_ADMIN_PASSWORD", "")
        self.secrets_dir = secrets_dir

    def token(self):
        # The master realm's access tokens last about a minute: reuse one for at most 30 seconds.
        if getattr(self, "_token", None) and time.monotonic() - self._issued < 30:
            return self._token
        token = token_for_retrying(self.base, self.user, self.password)
        if not token:
            fail("the operator cannot sign in")
        self._token, self._issued = token, time.monotonic()
        return token

    def api(self, method, path, body=None):
        return call(method, f"{self.base}/admin/realms{path}", self.token(), body=body)


def legacy_template(mutate=None):
    with open(LEGACY, encoding="utf-8") as handle:
        text = handle.read()
    text = text.replace("${HR_DEV_ORIGIN}", "https://rehearsal.invalid")
    text = text.replace("${DIVALHR_KEYCLOAK_PROVISIONER_SECRET}", secrets.token_urlsafe(32))
    realm = json.loads(text)
    drop_fixed_ids(realm)
    if mutate:
        mutate(realm)
    return realm


def drop_fixed_ids(node):
    """Group ids are unique across every realm of a Keycloak, and the fixture carries the ids the
    real realm already uses, so the import would answer 409. Keycloak generates fresh ones."""
    if isinstance(node, dict):
        node.pop("id", None)
        for value in node.values():
            drop_fixed_ids(value)
    elif isinstance(node, list):
        for value in node:
            drop_fixed_ids(value)


def create_realm(kc, name, mutate=None):
    kc.api("DELETE", f"/{name}")
    realm = legacy_template(mutate)
    realm["realm"] = name
    realm["displayName"] = name
    status, _, _ = kc.api("POST", "", realm)
    if status != 201:
        fail(f"importing the legacy realm {name} returned {status}")


def create_user(kc, realm, username, with_authenticator):
    credentials = [{"type": "password", "value": secrets.token_urlsafe(18), "temporary": False}]
    if with_authenticator:
        credentials.append(
            {
                "type": "otp",
                "userLabel": "rehearsal authenticator",
                "secretData": json.dumps({"value": base64.b32encode(secrets.token_bytes(20)).decode()}),
                "credentialData": json.dumps(
                    {"subType": "totp", "digits": 6, "counter": 0, "period": 30, "algorithm": "HmacSHA1"}
                ),
            }
        )
    status, _, _ = kc.api(
        "POST",
        f"/{realm}/users",
        {
            "username": username,
            "enabled": True,
            "email": f"{username}@example.invalid",
            "emailVerified": True,
            "firstName": "Rehearsal",
            "lastName": "Synthetic",
            "credentials": credentials,
        },
    )
    if status != 201:
        fail(f"creating the synthetic user {username} returned {status}")


def flat_rows(kc, realm, alias):
    status, rows, _ = kc.api("GET", f"/{realm}/authentication/flows/{quote(alias)}/executions")
    if status != 200 or not isinstance(rows, list):
        fail(f"reading the flow '{alias}' returned {status}")
    return rows


def all_flows(kc, realm):
    """Every flow: alias -> its flattened rows, with ids (so preservation is exact).

    Keycloak lists only top-level flows; a sub-flow appears as a row (its alias is the row's
    displayName), so the walk follows those rows to reach the built-in sub-flows too."""
    status, flows, _ = kc.api("GET", f"/{realm}/authentication/flows")
    if status != 200:
        fail(f"listing the flows returned {status}")
    result = {}
    pending = [flow["alias"] for flow in flows]
    while pending:
        alias = pending.pop()
        if alias in result:
            continue
        rows = flat_rows(kc, realm, alias)
        result[alias] = [
            [r["id"], r.get("level", 0), r.get("providerId") or r.get("displayName"), r.get("requirement")]
            for r in rows
        ]
        pending.extend(r["displayName"] for r in rows if r.get("authenticationFlow") and r.get("displayName"))
    return result


def users_state(kc, realm):
    status, users, _ = kc.api("GET", f"/{realm}/users?max=1000")
    if status != 200:
        fail(f"listing the users returned {status}")
    state = []
    for user in sorted(users, key=lambda u: u["username"]):
        status, creds, _ = kc.api("GET", f"/{realm}/users/{user['id']}/credentials")
        if status != 200:
            fail(f"listing credentials returned {status}")
        state.append(
            {
                **{k: user.get(k) for k in ("id", "username", "enabled", "emailVerified", "createdTimestamp")},
                "credentials": sorted(
                    [[c.get("id"), c.get("type"), c.get("createdDate"), c.get("userLabel")] for c in creds]
                ),
            }
        )
    return state


def settings(kc, realm):
    status, rep, _ = kc.api("GET", f"/{realm}")
    if status != 200:
        fail(f"reading the realm returned {status}")
    return {key: rep.get(key) for key in SETTINGS}


def snapshot(kc, realm):
    return {"settings": settings(kc, realm), "flows": all_flows(kc, realm), "users": users_state(kc, realm)}


def aligned(kc, realm, alias):
    """Independent check of a reset flow, read as Keycloak lists it (flattened, with levels)."""
    rows = flat_rows(kc, realm, alias)
    top = [r for r in rows if (r.get("level") or 0) == 0]
    steps = [r for r in top if not r.get("authenticationFlow")]
    subs = [r for r in top if r.get("authenticationFlow")]
    if [r.get("providerId") for r in steps] != FIRST_STEPS or len(subs) != 1:
        return False
    at = rows.index(subs[0])
    inner = []
    for r in rows[at + 1 :]:
        if (r.get("level") or 0) <= 0:
            break
        if r.get("level") == 1:
            inner.append((r.get("providerId"), r.get("requirement")))
    return (
        all(r.get("requirement") == "REQUIRED" for r in steps)
        and subs[0].get("requirement") == "CONDITIONAL"
        and inner == [("conditional-user-configured", "REQUIRED"), ("auth-otp-form", "REQUIRED")]
    )


def run_align(kc, realm, *flags):
    result = subprocess.run(
        [sys.executable, ALIGN, kc.base, kc.secrets_dir, "--realm", realm, *flags],
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )
    for line in (result.stdout + result.stderr).splitlines():
        print("    " + line, flush=True)
    return result


def only(snap, *parts):
    return {part: snap[part] for part in parts}


def originals(snap):
    return {alias: snap["flows"][alias] for alias in ORIGINAL_FLOWS}


def scenario(kc):
    create_realm(kc, OK_REALM)
    create_user(kc, OK_REALM, "rehearsal-plain", False)
    create_user(kc, OK_REALM, "rehearsal-authenticator", True)
    before = snapshot(kc, OK_REALM)
    s = before["settings"]
    check(
        s["resetPasswordAllowed"] is False and not s["loginTheme"] and s["resetCredentialsFlow"] == "reset credentials",
        "legacy realm: password reset off, no theme, bound to the original reset flow",
    )
    check(
        [r[2] for r in before["flows"]["Reset - Conditional OTP"]] == ["conditional-user-configured", "reset-otp"],
        "legacy realm: the original second-factor step is reset-otp",
    )
    check(
        any(u["username"] == "rehearsal-authenticator" and any(c[1] == "otp" for c in u["credentials"]) for u in before["users"]),
        "synthetic users exist, one with an authenticator",
    )
    staged = run_align(kc, OK_REALM, "--stop-before-bind")
    mid = snapshot(kc, OK_REALM)
    check(staged.returncode == 0, "stage 1 (copy, align, verify, stop) succeeds")
    check(aligned(kc, OK_REALM, ALIGNED_FLOW), "the copied flow is verified aligned while still unbound")
    check(
        mid["settings"] == before["settings"],
        "before binding: bound flow, password reset and theme are exactly as they were",
    )
    check(originals(mid) == originals(before), "before binding: the original flows are untouched")
    check(mid["users"] == before["users"], "before binding: users and authenticators are unchanged")

    full = run_align(kc, OK_REALM)
    after = snapshot(kc, OK_REALM)
    check(full.returncode == 0, "the full run succeeds")
    a = after["settings"]
    check(
        a["resetCredentialsFlow"] == ALIGNED_FLOW and a["resetPasswordAllowed"] is True and a["loginTheme"] == "divalhr",
        "after the full run: the verified copy is bound, password reset is on, the theme is set",
    )
    check(aligned(kc, OK_REALM, a["resetCredentialsFlow"]), "the realm's actively bound flow is verified aligned")
    check(originals(after) == originals(before), "the original flows are preserved row for row (ids included)")
    check(after["users"] == before["users"], "every user, credential and authenticator is unchanged (ids and dates)")

    again = run_align(kc, OK_REALM)
    third = snapshot(kc, OK_REALM)
    check(again.returncode == 0 and "reset flow: present" in again.stdout, "a second run reports everything present")
    check(third == after, "a second run changes nothing (settings, every flow, every user)")

    back = run_align(kc, OK_REALM, "--rollback")
    rolled = snapshot(kc, OK_REALM)
    check(back.returncode == 0, "rollback succeeds")
    check(
        rolled["settings"]["resetCredentialsFlow"] == "reset credentials" and rolled["settings"]["resetPasswordAllowed"] is False,
        "rollback: the previous safe binding is back and password reset is off",
    )
    check(originals(rolled) == originals(before), "rollback: the original flows are as they were")
    check(rolled["users"] == before["users"], "rollback: users and authenticators are unchanged")
    check(ALIGNED_FLOW in rolled["flows"], "rollback: the verified copy is kept")
    forward = run_align(kc, OK_REALM)
    last = snapshot(kc, OK_REALM)
    check(
        forward.returncode == 0 and "reset flow copy: present" in forward.stdout,
        "aligning again after a rollback reuses the copy",
    )
    check(
        last["settings"]["resetCredentialsFlow"] == ALIGNED_FLOW and last["flows"] == third["flows"],
        "and ends in the same aligned state without a second copy",
    )

    def unexpected(realm):
        for flow in realm["authenticationFlows"]:
            if flow["alias"] == "Reset - Conditional OTP":
                flow["authenticationExecutions"].append(
                    {
                        "authenticator": "webauthn-authenticator",
                        "authenticatorFlow": False,
                        "requirement": "REQUIRED",
                        "priority": 30,
                        "autheticatorFlow": False,
                        "userSetupAllowed": False,
                    }
                )

    create_realm(kc, STOP_REALM, unexpected)
    create_user(kc, STOP_REALM, "rehearsal-authenticator", True)
    status, _, _ = kc.api(
        "POST",
        f"/{STOP_REALM}/authentication/flows/{quote('Reset - Conditional OTP')}/executions/execution",
        {"provider": "auth-otp-form"},
    )
    print(f"INFO adding a step to the built-in flow directly returns HTTP {status} (the reason a copy is made)")
    bad_before = snapshot(kc, STOP_REALM)
    bad = run_align(kc, STOP_REALM)
    bad_after = snapshot(kc, STOP_REALM)
    check(bad.returncode != 0 and "unexpected shape" in bad.stderr, "an unexpected flow shape stops the run")
    check(
        bad_after == bad_before and bad_after["settings"]["resetPasswordAllowed"] is False,
        "after the failure nothing changed: same settings, flows (no copy), users; password reset still off",
    )


def main() -> None:
    if len(sys.argv) != 3:
        fail("usage: realm_align_rehearsal.py <admin base url> <secrets dir>")
    base = sys.argv[1].rstrip("/")
    if os.environ.get("HR_DEV_REHEARSAL") != "1":
        fail("this runs only inside a rehearsal or the CI stack: set HR_DEV_REHEARSAL=1")
    if urllib.parse.urlparse(base).hostname not in ("localhost", "127.0.0.1", "::1"):
        fail("this runs only against a loopback Keycloak")
    kc = Keycloak(base, sys.argv[2])
    try:
        scenario(kc)
    finally:
        for name in (OK_REALM, STOP_REALM):
            kc.api("DELETE", f"/{name}")
    if FAILURES:
        print(f"FAIL realm alignment migration: {len(FAILURES)} check(s) failed")
        sys.exit(1)
    print("PASS realm alignment migration")


if __name__ == "__main__":
    main()
