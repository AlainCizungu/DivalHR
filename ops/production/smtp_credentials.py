#!/usr/bin/env python3
"""OPS-PROD-003 (Issue #243, Stage 5B): the Amazon SES SMTP credential of the controlled pilot.

  smtp_credentials.py plan   --commit SHA --sender-domain DOMAIN
  smtp_credentials.py apply  --commit SHA --sender-domain DOMAIN --approval REF
  smtp_credentials.py verify --commit SHA --sender-domain DOMAIN

Only after the SEPARATE explicit approval of Stage 5B. `apply` creates ONE dedicated IAM user whose only
permission is `ses:SendRawEmail` on the verified sender-domain identity and only from that domain, creates its
access key, derives the SES SMTP password from the access-key secret inside this process, and stores the
password directly in the Secrets Manager secret `divalhr/production/mail/DIVALHR_MAIL_PASSWORD` (encrypted with
the environment key). Nothing is printed, exported, put on a command line or written to evidence: the access-key
secret and the SMTP password exist only in this process's memory and in one mode-0600 scratch file that is
removed at once.

  - It never creates a general-purpose key and attaches no managed policy.
  - It never overwrites an existing user or secret: an existing one is a collision and the stage stops.
  - If the credential cannot be stored without exposure the stage stops; it never retries or deletes anything.
    A key created before a later failure is reported by its position only (no value) for an architect decision.
  - It sends no e-mail. LAUNCH-003 owns the first synthetic delivery test.

The non-secret SMTP username (the access-key id) is written ONLY to a private (0600) file for the host's
config/mail.env, never to the redacted evidence. Exit codes: 0 ok; 3 blockers; 2 refused or failed.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import provlib as lib  # noqa: E402

USER = "divalhr-prod-ses-smtp"
USER_PATH = "/divalhr/production/"
SECRET_NAME = "divalhr/production/mail/DIVALHR_MAIL_PASSWORD"
KEY_ALIAS = "alias/divalhr-prod"
POLICY_NAME = "ses-send-raw-email-sender-domain"
EVIDENCE = lib.REPO / "smtp-evidence"
LEDGER = EVIDENCE / "approvals"
DOMAIN = re.compile(r"^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$")
SMTP_PORT = 587

READ = {
    ("sts", "get-caller-identity"),
    ("sesv2", "get-email-identity"),
    ("secretsmanager", "describe-secret"),
    ("iam", "get-user"),
    ("iam", "get-user-policy"),
    ("iam", "list-access-keys"),
    ("iam", "list-attached-user-policies"),
    ("iam", "list-user-policies"),
    ("kms", "describe-key"),
}
WRITE = {
    ("iam", "create-user"),
    ("iam", "put-user-policy"),
    ("iam", "create-access-key"),
    ("secretsmanager", "create-secret"),
}

SES_DATE, SES_SERVICE, SES_MESSAGE, SES_TERMINAL, SES_VERSION = "11111111", "ses", "SendRawEmail", "aws4_request", 0x04


def _sign(key: bytes, message: str) -> bytes:
    return hmac.new(key, message.encode("utf-8"), hashlib.sha256).digest()


def smtp_password(secret_access_key: str, region: str) -> str:
    """The documented SigV4-derived SES SMTP password for an IAM access-key secret (version 4)."""
    signature = _sign(("AWS4" + secret_access_key).encode("utf-8"), SES_DATE)
    for part in (region, SES_SERVICE, SES_TERMINAL, SES_MESSAGE):
        signature = _sign(signature, part)
    return base64.b64encode(bytes([SES_VERSION]) + signature).decode("ascii")


def identity_arn(account: str, domain: str) -> str:
    return f"arn:aws:ses:{lib.REGION}:{account}:identity/{domain}"


def policy_document(account: str, domain: str) -> str:
    return json.dumps(
        {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Sid": "SendOnlyFromTheSenderDomain",
                    "Effect": "Allow",
                    "Action": "ses:SendRawEmail",
                    "Resource": identity_arn(account, domain),
                    "Condition": {"StringLike": {"ses:FromAddress": f"*@{domain}"}},
                }
            ],
        }
    )


def collisions(aws: lib.Aws, domain: str) -> list[str]:
    found = []
    if aws.call("iam", "get-user", "--user-name", USER, expect_failure=True):
        found.append("the SMTP IAM user")
    if aws.call("secretsmanager", "describe-secret", "--secret-id", SECRET_NAME, expect_failure=True):
        found.append("the mail password secret")
    return found


def prerequisites(aws: lib.Aws, domain: str) -> list[str]:
    problems = []
    identity = aws.call("sesv2", "get-email-identity", "--email-identity", domain, expect_failure=True)
    if not identity or identity.get("VerifiedForSendingStatus") is not True:
        problems.append("the sender-domain SES identity is not verified for sending")
    if not aws.call("kms", "describe-key", "--key-id", KEY_ALIAS, expect_failure=True):
        problems.append("the environment key alias is absent (the foundation is not applied)")
    return problems


def cmd_plan(aws: lib.Aws, account: str, args: argparse.Namespace) -> int:
    found, problems = collisions(aws, args.sender_domain), prerequisites(aws, args.sender_domain)
    lib.report([
        "# SES SMTP credential: plan (read-only)",
        "would create one IAM user (ses:SendRawEmail on the sender-domain identity only), one access key, and the",
        "secret divalhr/production/mail/DIVALHR_MAIL_PASSWORD; the password is never displayed",
        "estimated cost: Secrets Manager about USD 0.40 a month; IAM and SES SMTP have no standing charge",
        "collisions: " + (", ".join(found) if found else "none"),
        "prerequisite problems: " + ("; ".join(problems) if problems else "none"),
        "NO AWS RESOURCE WAS CHANGED, NO E-MAIL WAS SENT",
    ])
    return lib.EXIT_BLOCKED if found or problems else lib.EXIT_OK


def cmd_apply(aws: lib.Aws, account: str, commit: str, tree: str, args: argparse.Namespace) -> int:
    found, problems = collisions(aws, args.sender_domain), prerequisites(aws, args.sender_domain)
    if found or problems:
        lib.stop("; ".join([*found, *problems]) + "; nothing was changed")
    lib.consume_approval(LEDGER, "smtp-apply", args.approval, {"commit": commit, "tree": tree, "domain": args.sender_domain})
    created: list[str] = []
    scratch = None
    try:
        aws.call("iam", "create-user", "--user-name", USER, "--path", USER_PATH,
                 "--tags", "Key=Project,Value=divalhr", "Key=Environment,Value=production", "Key=Story,Value=OPS-PROD-003")
        created.append("iam user")
        aws.call("iam", "put-user-policy", "--user-name", USER, "--policy-name", POLICY_NAME,
                 "--policy-document", policy_document(account, args.sender_domain))
        created.append("user policy")
        key = aws.call("iam", "create-access-key", "--user-name", USER)["AccessKey"]
        created.append("access key")
        username, secret = key["AccessKeyId"], key["SecretAccessKey"]
        password = smtp_password(secret, lib.REGION)
        del key, secret
        fd, scratch = tempfile.mkstemp(prefix="divalhr-smtp.", dir="/dev/shm" if os.path.isdir("/dev/shm") else None)
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(password)
        aws.call("secretsmanager", "create-secret", "--name", SECRET_NAME, "--kms-key-id", KEY_ALIAS,
                 "--description", "DivalHR production SES SMTP password (controlled pilot)",
                 "--secret-string", f"file://{scratch}")
        created.append("mail secret")
    except (lib.Refused, KeyError) as error:
        lib.report([f"STOP: {error}", "created before the stop (no values shown): " + (", ".join(created) or "nothing"),
                    "Do not retry, delete or repair: the architect decides what happens to anything created."])
        return lib.EXIT_REFUSED
    finally:
        password = ""  # noqa: F841
        if scratch and os.path.exists(scratch):
            with open(scratch, "w") as handle:
                handle.write("0" * 64)
            os.remove(scratch)
    private = lib.private_dir(EVIDENCE / "private")
    user_file = private / "smtp-username.txt"
    user_file.write_text(username + "\n")
    os.chmod(user_file, 0o600)
    out = EVIDENCE / lib.now_utc()
    lib.write_evidence(out, {"apply.md": "\n".join([
        "# SES SMTP credential: apply (redacted)", f"commit {commit}", f"tree {tree}",
        f"SMTP host email-smtp.{lib.REGION}.amazonaws.com, port {SMTP_PORT} (via the SES SMTP VPC endpoint)",
        f"sender domain {args.sender_domain}",
        "credential: one dedicated IAM user, ses:SendRawEmail on the sender-domain identity only, one access key",
        f"password stored in Secrets Manager secret {SECRET_NAME}, encrypted with the environment key; never displayed",
        "credential identifier (the SMTP username) is in the private evidence file, not here",
        "NO E-MAIL WAS SENT; NO GENERAL-PURPOSE ACCESS KEY WAS CREATED",
    ]) + "\n"}, {account})
    lib.report(["created: " + ", ".join(created), f"evidence: {out.relative_to(lib.REPO)}",
                "the SMTP username is in smtp-evidence/private/smtp-username.txt (0600) for config/mail.env; next: verify"])
    return lib.EXIT_OK


def cmd_verify(aws: lib.Aws, account: str, commit: str, tree: str, args: argparse.Namespace) -> int:
    results: list[tuple[str, bool]] = []
    user = aws.call("iam", "get-user", "--user-name", USER, expect_failure=True)
    results.append(("the SMTP IAM user exists", bool(user)))
    keys = (aws.call("iam", "list-access-keys", "--user-name", USER, expect_failure=True) or {}).get("AccessKeyMetadata", [])
    results.append(("exactly one active access key", len(keys) == 1 and keys[0].get("Status") == "Active"))
    attached = (aws.call("iam", "list-attached-user-policies", "--user-name", USER, expect_failure=True) or {}).get("AttachedPolicies", [])
    results.append(("no managed policy attached", not attached))
    inline = (aws.call("iam", "list-user-policies", "--user-name", USER, expect_failure=True) or {}).get("PolicyNames", [])
    results.append(("exactly one inline policy", inline == [POLICY_NAME]))
    document = (aws.call("iam", "get-user-policy", "--user-name", USER, "--policy-name", POLICY_NAME, expect_failure=True) or {}).get("PolicyDocument", {})
    statements = document.get("Statement", [])
    ok = (
        len(statements) == 1
        and statements[0].get("Action") == "ses:SendRawEmail"
        and statements[0].get("Effect") == "Allow"
        and statements[0].get("Resource") == identity_arn(account, args.sender_domain)
        and statements[0].get("Condition", {}).get("StringLike", {}).get("ses:FromAddress") == f"*@{args.sender_domain}"
    )
    results.append(("policy: SendRawEmail on the sender-domain identity from that domain only", ok))
    secret = aws.call("secretsmanager", "describe-secret", "--secret-id", SECRET_NAME, expect_failure=True)
    results.append(("the mail password secret exists (value not read)", bool(secret)))
    results.append(("the secret uses a customer-managed key", bool(secret) and bool(secret.get("KmsKeyId"))))
    lines = ["# SES SMTP credential: verification", f"commit {commit}", f"tree {tree}"]
    lines += [f"{'PASS' if good else 'FAIL'} {name}" for name, good in results]
    failed = [name for name, good in results if not good]
    lines += ["RESULT: " + ("PASS" if not failed else "FAIL"), "NO SECRET WAS READ; NO AWS RESOURCE WAS CHANGED"]
    out = EVIDENCE / lib.now_utc()
    lib.write_evidence(out, {"verify.md": "\n".join(lines) + "\n"}, {account})
    lib.report(lines + [f"evidence: {out.relative_to(lib.REPO)}"])
    return lib.EXIT_OK if not failed else lib.EXIT_BLOCKED


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["plan", "apply", "verify"])
    parser.add_argument("--commit", required=True)
    parser.add_argument("--sender-domain", required=True)
    parser.add_argument("--approval")
    args = parser.parse_args(argv)
    try:
        if not DOMAIN.match(args.sender_domain):
            lib.stop("--sender-domain must be a lower-case domain name (never an address)")
        lib.require_args(args.commit, args.approval if args.command == "apply" else None)
        if args.command == "apply" and not args.approval:
            lib.stop("apply needs --approval (the written approval reference of Stage 5B)")
        tree = lib.require_clean_checkout(args.commit)
        aws = lib.Aws(lib.REGION, READ, WRITE)
        account = aws.identity()
        if args.command == "plan":
            return cmd_plan(aws, account, args)
        if args.command == "apply":
            return cmd_apply(aws, account, args.commit, tree, args)
        return cmd_verify(aws, account, args.commit, tree, args)
    except lib.Refused as error:
        sys.stderr.write(f"STOP: {error}\n")
        return lib.EXIT_REFUSED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
