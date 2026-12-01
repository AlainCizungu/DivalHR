#!/usr/bin/env python3
"""OPS-PROD-003 (Issue #243): shared guard rails of the production provisioning tools.

Imported by tfstate.py, tfplan.py, smtp_credentials.py and infra_evidence.py. It holds only
mechanisms that every mutating or evidencing stage needs: a clean, approved checkout; one-run
approval ledgers; an AWS CLI wrapper that can call nothing outside an explicit allow-list; the region
and endpoint guard; redaction of evidence; and read-only, checksummed evidence files.

Nothing here talks to GitHub, DNS, hr-dev or Terraform state.
"""
from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

REGION = "us-east-1"
REPO = Path(__file__).resolve().parents[2]
# Paths whose cleanliness decides whether the checkout is the reviewed code.
GUARDED = ("infrastructure", "ops", "scripts/ops", "docs/OPS-PRODUCTION-PROVISIONING.md")
PRODUCTION_CEILING_USD = 289  # architect decision on Issue #243: stop when the projection exceeds it

EXIT_OK, EXIT_BLOCKED, EXIT_REFUSED, EXIT_EVIDENCE = 0, 3, 2, 4


class Refused(Exception):
    """A gate refused. Nothing was changed by the tool before the refusal."""


def stop(message: str) -> "None":
    raise Refused(message)


def now_utc() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def sha256_file(path: Path | str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def git(*args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(REPO), *args], capture_output=True, text=True, check=False
    )
    if result.returncode != 0:
        raise Refused(f"git {args[0]} failed")
    return result.stdout.strip()


FULL_SHA = re.compile(r"^[0-9a-f]{40}$")
SHA_256 = re.compile(r"^[0-9a-f]{64}$")
APPROVAL_REF = re.compile(r"^[A-Za-z0-9._#:/-]{6,200}$")


def require_args(commit: str, approval: str | None = None) -> None:
    if not FULL_SHA.match(commit or ""):
        stop("--commit must be the full 40-character approved commit")
    if approval is not None and not APPROVAL_REF.match(approval or ""):
        stop("--approval must be the written approval reference of this one run")


def require_clean_checkout(commit: str) -> str:
    """HEAD is exactly the approved commit, merged to origin/main, and nothing under the guarded paths differs.

    Returns the tree id. Every approval of this story is bound to commit and tree.
    """
    if git("rev-parse", "HEAD") != commit:
        stop("the checkout is not at the approved commit")
    result = subprocess.run(
        ["git", "-C", str(REPO), "merge-base", "--is-ancestor", commit, "origin/main"], check=False
    )
    if result.returncode != 0:
        stop("the approved commit is not on origin/main (git fetch; approve a merged commit)")
    if git("status", "--porcelain", "--untracked-files=no"):
        stop("tracked files have uncommitted changes; use a clean worktree")
    if git("status", "--porcelain", "--untracked-files=all", "--", *GUARDED):
        stop("untracked or modified files exist under the production paths; use a clean worktree")
    return git("rev-parse", "HEAD^{tree}")


def consume_approval(ledger: Path, kind: str, approval: str, binding: dict) -> Path:
    """One approval, one run: the reference is consumed BEFORE the stage starts, whatever its outcome.

    The ledger is a local guard; the written approval on the issue remains the authority.
    """
    ledger.mkdir(parents=True, exist_ok=True)
    key = sha256_text(f"{kind}:{approval}")
    marker = ledger / key
    try:
        marker.mkdir()
    except FileExistsError:
        stop("this approval reference was already used for this stage; a new approval is required")
    (marker / "binding.json").write_text(json.dumps({"stage": kind, **binding}, sort_keys=True, indent=2))
    return marker


# ---------------------------------------------------------------------------------------------
# AWS access: one wrapper, an explicit allow-list per tool, and the region and endpoint guard.
# ---------------------------------------------------------------------------------------------
MUTATING_VERBS = (
    "create", "delete", "put", "update", "attach", "detach", "modify", "run", "start", "stop", "terminate",
    "tag", "untag", "enable", "disable", "set", "associate", "disassociate", "add", "remove", "register",
    "deregister", "authorize", "revoke", "import", "restore", "reset", "rotate", "send", "invoke", "write",
    "upload", "copy", "replace", "change", "request", "cancel",
)


def guard_environment(region: str = REGION) -> None:
    if region != REGION:
        stop(f"the production region is {REGION}; refusing {region}")
    for name in ("AWS_REGION", "AWS_DEFAULT_REGION"):
        if os.environ.get(name, region) != region:
            stop(f"{name} differs from {region}")
    for name in os.environ:
        if name.startswith("AWS_ENDPOINT_URL") or name == "AWS_CA_BUNDLE_OVERRIDE":
            stop("an AWS endpoint override is set; refusing")
    if not os.environ.get("AWS_PROFILE") and not os.environ.get("AWS_ACCESS_KEY_ID"):
        # a configured default profile may still exist; the identity check below decides
        pass


class Aws:
    """Calls the AWS CLI. `allowed` and `mutating` are the only operations this instance can ever run."""

    def __init__(self, region: str, allowed: set[tuple[str, str]], mutating: set[tuple[str, str]] | None = None):
        guard_environment(region)
        self.region = region
        self.allowed = set(allowed)
        self.mutating = set(mutating or ())
        self.operations: set[str] = set()

    def call(self, service: str, operation: str, *args: str, expect_failure: bool = False, text: bool = False):
        pair = (service, operation)
        if pair in self.mutating:
            pass
        elif pair in self.allowed:
            verb = operation.split("-", 1)[0]
            if verb in MUTATING_VERBS:
                stop(f"{service} {operation} is not a read operation")
        else:
            stop(f"{service} {operation} is not on this tool's allow-list")
        env = dict(os.environ, AWS_PAGER="", AWS_REGION=self.region, AWS_DEFAULT_REGION=self.region)
        command = ["aws", service, operation, *args, "--region", self.region, "--output", "text" if text else "json"]
        result = subprocess.run(command, capture_output=True, text=True, env=env, check=False)
        self.operations.add(f"{service} {operation}")
        if result.returncode != 0:
            if expect_failure:
                return None
            # The error text can carry identifiers; it is classified, never printed.
            raise Refused(f"{service} {operation} failed (exit {result.returncode})")
        if text:
            return result.stdout.strip()
        return json.loads(result.stdout) if result.stdout.strip() else {}

    def identity(self) -> str:
        data = self.call("sts", "get-caller-identity")
        account = data.get("Account", "")
        if not re.fullmatch(r"\d{12}", account):
            stop("no usable AWS identity")
        return account


# ---------------------------------------------------------------------------------------------
# Redaction and evidence files.
# ---------------------------------------------------------------------------------------------
IDENTIFIER_PATTERNS = (
    (re.compile(r"(?<!\d)\d{12}(?!\d)"), "an account id"),
    (re.compile(r"arn:aws[a-z-]*:"), "an ARN"),
    (re.compile(r"\b(?:vpc|subnet|sg|i|vol|ami|eni|rtb|igw|vpce|snap|acl|lt|sgr|rtbassoc|nat|eipalloc)-[0-9a-f]{8,17}\b"), "a resource id"),
    (re.compile(r"\bZ[0-9A-Z]{10,}\b"), "a hosted-zone id"),
    (re.compile(r"\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{12,}\b"), "an access key or principal id"),
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "an e-mail address"),
    (re.compile(r"\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b"), "an IP address"),
    (re.compile(r"divalhr-prod-[a-z-]*-\d{12}"), "an account-suffixed name"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"), "a private key"),
)


def redaction_findings(text: str, known: set[str] | None = None) -> list[str]:
    found = [label for pattern, label in IDENTIFIER_PATTERNS if pattern.search(text)]
    for value in known or ():
        if value and value in text:
            found.append("a value seen during the run")
    return found


def write_evidence(directory: Path, files: dict[str, str], known: set[str] | None = None, check: bool = True) -> None:
    """Writes read-only evidence plus SHA256SUMS. With `check`, refuses (writing nothing) if any file carries an identifier."""
    if check:
        for name, text in files.items():
            bad = redaction_findings(text, known)
            if bad:
                raise Refused(f"redaction check failed for {name}: {', '.join(sorted(set(bad)))}; nothing written")
    directory.mkdir(parents=True, exist_ok=True)
    sums = []
    for name, text in sorted(files.items()):
        path = directory / name
        if path.exists():
            os.chmod(path, stat.S_IWUSR | stat.S_IRUSR)
        path.write_text(text)
        os.chmod(path, stat.S_IRUSR)
        sums.append(f"{sha256_file(path)}  {name}")
    sums_path = directory / "SHA256SUMS"
    if sums_path.exists():
        os.chmod(sums_path, stat.S_IWUSR | stat.S_IRUSR)
    sums_path.write_text("\n".join(sums) + "\n")
    os.chmod(sums_path, stat.S_IRUSR)


def tool_checksums(paths: list[str]) -> dict[str, str]:
    return {p: sha256_file(REPO / p) for p in paths}


def private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    os.chmod(path, 0o700)
    return path


def report(lines: list[str]) -> None:
    sys.stdout.write("\n".join(lines) + "\n")
