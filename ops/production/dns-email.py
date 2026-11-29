#!/usr/bin/env python3
"""OPS-PROD-002: establish production DNS, ACM and SES identity for DivalHR (us-east-1).

Operator-run, from a clean checkout of the exact approved merged commit, with the operator's own
AWS CLI credentials. Resumable stages (each is one invocation):

  dns-email.py inspect                    --region us-east-1 --commit SHA   (reads only)
  dns-email.py prepare-dns-email          --region us-east-1 --commit SHA   (writes; consumes an approval)
  dns-email.py verify-delegation          --region us-east-1 --commit SHA   (reads only)
  dns-email.py submit-ses-production-access --region us-east-1 --commit SHA (one write; consumes an approval)
  dns-email.py verify                     --region us-east-1 --commit SHA   (reads only)
  dns-email.py check-evidence DIR [--expect-commit SHA]
  dns-email.py operations

Every AWS call goes through one exact allow-list: READS (describe/list/get) and WRITES, which are
exactly Route 53 create-hosted-zone and change-resource-record-sets, ACM request-certificate and SES v2
create-email-identity, put-email-identity-mail-from-attributes and put-account-details. Everything
else (delete, credentials, send-email, IAM, Terraform, any other service) is refused before a process
starts. There is no registrar (GoDaddy) automation: the owner changes the nameservers by hand.

Approvals: OPS_APPROVAL (an operator reference) is required by inspect, prepare-dns-email and
submit-ses-production-access, and is recorded as a hash in a local ledger. The two mutating stages
consume it before their first write, so one approval authorizes one run; a refused run consumes
nothing. The SES production-access contact is a private operator-local input (OPS_SES_CONTACT); it is
never printed, written to evidence or put on a command line.

Exit codes: 0 stage complete; 3 blocked (the stage result is recorded, never recreated); 2 refused
(usage, region, checkout, approval, ambiguity: nothing was written); 4 the redaction check failed.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import importlib.util
import json
import os
import re
import stat
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]

sys.dont_write_bytecode = True  # importing the shared helper must not leave files in a clean checkout
_spec = importlib.util.spec_from_file_location("divalhr_preflight_shared", HERE / "preflight.py")
_shared = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_shared)  # preflight.py only defines things when imported
Refusal = _shared.Refusal
SHA40 = _shared.SHA40
git_value = _shared.git_value
effective_region = _shared.effective_region

STATEMENT = "NO SMTP CREDENTIAL WAS CREATED; NO EMAIL WAS SENT; NO TERRAFORM OR PROVISIONING WAS RUN"
SCHEMA = 1
REGION = "us-east-1"
APEX = "divalhr.com"
WWW = "www.divalhr.com"
APP = "app.divalhr.com"
MAIL_FROM = "mail.divalhr.com"
CERT_NAMES = (APEX, WWW, APP)
SPF_TEXT = "v=spf1 include:amazonses.com -all"
DMARC_TEXT = "v=DMARC1; p=none; pct=100; adkim=r; aspf=r"
MX_TEXT = f"10 feedback-smtp.{REGION}.amazonses.com"
WEBSITE_URL = "https://dival.ai"
USE_CASE = (
    "Transactional e-mail only, sent from divalhr.com by the DivalHR HR platform: explicit employer-administrator "
    "invitations, account, security and workflow notices to people an administrator has chosen to invite. "
    "No marketing, no purchased or rented contacts, and no payroll or financial data in message bodies. "
    "Expected volume is below 100 messages a day. Bounces and complaints are monitored and suppressed "
    "recipients are not mailed again."
)
STAGES = ("inspect", "prepare-dns-email", "verify-delegation", "submit-ses-production-access", "verify")
MUTATING = ("prepare-dns-email", "submit-ses-production-access")
NEEDS_APPROVAL = ("inspect", *MUTATING)
PREREQ = {
    "inspect": (),
    "prepare-dns-email": ("inspect",),
    "verify-delegation": ("prepare-dns-email",),
    "submit-ses-production-access": ("prepare-dns-email", "verify-delegation"),
    "verify": ("prepare-dns-email", "verify-delegation", "submit-ses-production-access"),
}
EXIT_OK, EXIT_BLOCKED, EXIT_REFUSED, EXIT_EVIDENCE = 0, 3, 2, 4
# Bounded waits (seconds): ACM validation records appear in moments; SES and ACM verification can take longer.
DEFAULT_POLL = {"prepare-dns-email": 120, "submit-ses-production-access": 600, "verify": 900}

STATUSES = frozenset(
    {
        "PASS", "FAIL", "INFO", "NOT_RUN", "ABSENT", "OURS", "FOREIGN", "AMBIGUOUS", "CONFLICT", "CLEAN",
        "CREATED", "RESUMED", "MATCH", "MISMATCH", "ISSUED", "PENDING", "VERIFIED", "UNKNOWN",
        "SUBMITTED", "APPROVED", "DENIED", "SUCCESS", "TIMEOUT", "INCOMPLETE",
    }
)

# ---- the exact AWS boundary ----------------------------------------------------------------
READS = frozenset(
    {
        ("sts", "get-caller-identity"),
        ("route53", "list-hosted-zones-by-name"),
        ("route53", "get-hosted-zone"),
        ("route53", "list-resource-record-sets"),
        ("acm", "list-certificates"),
        ("acm", "describe-certificate"),
        ("sesv2", "get-email-identity"),
        ("sesv2", "get-account"),
    }
)
WRITES = frozenset(
    {
        ("route53", "create-hosted-zone"),
        ("route53", "change-resource-record-sets"),
        ("acm", "request-certificate"),
        ("sesv2", "create-email-identity"),
        ("sesv2", "put-email-identity-mail-from-attributes"),
        ("sesv2", "put-account-details"),
    }
)
FLAGS = {
    ("sts", "get-caller-identity"): frozenset(),
    ("route53", "list-hosted-zones-by-name"): frozenset({"--dns-name", "--max-items"}),
    ("route53", "get-hosted-zone"): frozenset({"--id"}),
    ("route53", "list-resource-record-sets"): frozenset({"--hosted-zone-id"}),
    ("acm", "list-certificates"): frozenset({"--includes", "--certificate-statuses"}),
    ("acm", "describe-certificate"): frozenset({"--certificate-arn"}),
    ("sesv2", "get-email-identity"): frozenset({"--email-identity"}),
    ("sesv2", "get-account"): frozenset(),
    ("route53", "create-hosted-zone"): frozenset({"--name", "--caller-reference"}),
    ("route53", "change-resource-record-sets"): frozenset({"--hosted-zone-id", "--change-batch"}),
    ("acm", "request-certificate"): frozenset(
        {"--domain-name", "--subject-alternative-names", "--validation-method", "--idempotency-token"}
    ),
    ("sesv2", "create-email-identity"): frozenset({"--email-identity", "--dkim-signing-attributes"}),
    ("sesv2", "put-email-identity-mail-from-attributes"): frozenset(
        {"--email-identity", "--mail-from-domain", "--behavior-on-mx-failure"}
    ),
    ("sesv2", "put-account-details"): frozenset({"--cli-input-json"}),
}
# Defence in depth: whatever else is ever added, these verbs and services can never be reached.
NEVER_VERB = re.compile(
    r"(^|-)(delete|remove|send|terminate|disassociate|detach|revoke|reset|cancel|invoke|import|export|"
    r"rotate|restore|enable|disable|tag|untag|attach|run|start|stop)(-|$)"
)
NEVER_SERVICE = frozenset({"iam", "ssm", "secretsmanager", "kms", "s3", "s3api", "ec2", "ecr", "sns", "logs", "terraform"})
DENIED = re.compile(r"AccessDenied|UnauthorizedOperation|UnauthorizedAccess|not authorized|AuthFailure|OptInRequired", re.I)
NOT_FOUND = re.compile(r"NotFoundException|NoSuchHostedZone|ResourceNotFound|NoSuchEntity|does not exist", re.I)
EXISTS = re.compile(r"AlreadyExists|HostedZoneAlreadyExists|ConflictException", re.I)

# The exact AWS SES v2 enum for Easy DKIM (RSA_2048_BIT or RSA_1024_BIT; the shortened RSA_2048 is invalid).
DKIM_KEY_LENGTH = "NextSigningKeyLength=RSA_2048_BIT"
ZONE_ID = re.compile(r"Z[0-9A-Z]{8,32}")
NS_HOST = re.compile(r"ns-\d{1,4}\.awsdns-\d{2}\.(com|net|org|co\.uk)")
CERT_ARN = re.compile(r"arn:aws:acm:us-east-1:\d{12}:certificate/[0-9a-f-]{36}")
APPROVAL = re.compile(r"[A-Za-z0-9._#:/-]{8,120}")
CONTACT = re.compile(r"[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+")
ACM_NAME = re.compile(r"_[0-9a-f]{32}\.(divalhr\.com|www\.divalhr\.com|app\.divalhr\.com)\.")
ACM_VALUE = re.compile(r"_[0-9a-f]{32}\.[a-z0-9]{8,}\.acm-validations\.aws\.")
DKIM_TOKEN = re.compile(r"[a-z0-9]{32}")

# Patterns that may never appear in evidence: the preflight set plus this story's.
SCRUB = dict(_shared.SCRUB)
SCRUB.update(
    {
        "dkim-token": re.compile(r"(?<![0-9a-z])[0-9a-z]{32}(?![0-9a-z])"),
        "nameserver": re.compile(r"awsdns", re.I),
        "acm-validation-host": re.compile(r"acm-validations", re.I),
        "dkim-host": re.compile(r"dkim\.amazonses", re.I),
        "registrar": re.compile(r"godaddy|domaincontrol", re.I),
        "validation-name": re.compile(r"\b_[0-9a-f]{20,}\b", re.I),
    }
)


# Operator-only inputs: read once at start-up, then removed from the process environment so that no child
# process (aws, dig, git, the shared helper) can ever inherit them.
OPERATOR: dict = {"approval": "", "contact": ""}
CHILD_ENV_KEEP = re.compile(
    r"PATH|HOME|USER|LOGNAME|TMPDIR|TZ|TERM|LANG|LC_[A-Z_]+|AWS_[A-Z0-9_]+|SSL_CERT_FILE|SSL_CERT_DIR|"
    r"CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy"
)


def child_env() -> dict:
    """The environment every child process receives: only what authenticates and resolves, never an OPS_ value."""
    return {k: v for k, v in os.environ.items() if CHILD_ENV_KEEP.fullmatch(k) and not k.upper().startswith("OPS_")}


def capture_operator_env() -> None:
    OPERATOR["approval"] = os.environ.get("OPS_APPROVAL", "")
    OPERATOR["contact"] = os.environ.get("OPS_SES_CONTACT", "")
    sanitized = child_env()
    os.environ.clear()
    os.environ.update(sanitized)


def now_utc() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc)


def iso(moment: datetime.datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def fp(value: str) -> str:
    return sha(value)[:16]


def flag_values(args) -> dict:
    parsed: dict = {}
    current = None
    for token in args:
        if token.startswith("--"):
            current = token
            parsed[current] = []
        elif current is None:
            raise Refusal("a value without a flag")
        else:
            parsed[current].append(token)
    return parsed


def check_op(service: str, operation: str, args, write: bool, state_dir: Path | None = None) -> None:
    if not re.fullmatch(r"[a-z0-9-]+", service) or not re.fullmatch(r"[a-z0-9-]+", operation):
        raise Refusal("malformed AWS operation name")
    pair = (service, operation)
    if service in NEVER_SERVICE or NEVER_VERB.search(operation):
        raise Refusal(f"{service} {operation} can never be called by this tool")
    if write and pair not in WRITES:
        raise Refusal(f"{service} {operation} is not on the write allow-list")
    if not write:
        if pair not in READS:
            raise Refusal(f"{service} {operation} is not on the read allow-list")
        if not operation.startswith(("describe-", "list-", "get-")):
            raise Refusal(f"{service} {operation} is not a read operation")
    allowed = FLAGS[pair]
    parsed = flag_values(args)
    for flag in parsed:
        if flag not in allowed:
            raise Refusal(f"argument {flag} is not permitted for {service} {operation}")
    for values in parsed.values():
        for value in values:
            if "*" in value:
                raise Refusal("a wildcard is never permitted")
    if write:
        check_write_values(pair, parsed, state_dir)


def one(parsed: dict, flag: str) -> str:
    values = parsed.get(flag)
    if not values or len(values) != 1:
        raise Refusal(f"{flag} needs exactly one value")
    return values[0]


def check_write_values(pair, parsed: dict, state_dir: Path | None) -> None:
    if pair == ("route53", "create-hosted-zone"):
        if one(parsed, "--name") != APEX or not re.fullmatch(r"divalhr-ops-002-[0-9a-f]{24}", one(parsed, "--caller-reference")):
            raise Refusal("create-hosted-zone is only for the apex domain with the workflow caller reference")
    elif pair == ("acm", "request-certificate"):
        sans = parsed.get("--subject-alternative-names", [])
        if one(parsed, "--domain-name") != APEX or sorted(sans) != sorted([WWW, APP]) or one(parsed, "--validation-method") != "DNS":
            raise Refusal("request-certificate is only for exactly the three production names with DNS validation")
        if not re.fullmatch(r"[0-9a-f]{32}", one(parsed, "--idempotency-token")):
            raise Refusal("request-certificate needs the workflow idempotency token")
    elif pair == ("sesv2", "create-email-identity"):
        if one(parsed, "--email-identity") != APEX or one(parsed, "--dkim-signing-attributes") != DKIM_KEY_LENGTH:
            raise Refusal("create-email-identity is only for the apex domain with Easy DKIM")
    elif pair == ("sesv2", "put-email-identity-mail-from-attributes"):
        if (
            one(parsed, "--email-identity") != APEX
            or one(parsed, "--mail-from-domain") != MAIL_FROM
            or one(parsed, "--behavior-on-mx-failure") != "REJECT_MESSAGE"
        ):
            raise Refusal("the custom MAIL FROM must be the approved subdomain and must reject on MX failure")
    elif pair == ("route53", "change-resource-record-sets"):
        if not ZONE_ID.fullmatch(one(parsed, "--hosted-zone-id")):
            raise Refusal("a malformed hosted zone id")
        batch = payload_path(one(parsed, "--change-batch"), "change-batch.json", state_dir)
        validate_change_batch(json.loads(batch.read_text(encoding="utf-8")))
    elif pair == ("sesv2", "put-account-details"):
        path = payload_path(one(parsed, "--cli-input-json"), "account-details.json", state_dir)
        validate_account_payload(json.loads(path.read_text(encoding="utf-8")))


def payload_path(value: str, name: str, state_dir: Path | None) -> Path:
    if state_dir is None or value != f"file://{state_dir / name}":
        raise Refusal("the payload must be the workflow's own file inside the state directory")
    return state_dir / name


# ---- exact record policy ---------------------------------------------------------------------
def txt(value: str) -> str:
    return '"' + value + '"'


def allowed_record(name: str, rtype: str, values: list, ttl) -> bool:
    if not isinstance(values, list) or len(values) != 1 or ttl != 300:
        return False
    value = values[0]
    if rtype == "CNAME" and ACM_NAME.fullmatch(name):
        return bool(ACM_VALUE.fullmatch(value))
    if rtype == "CNAME":
        m = re.fullmatch(r"([a-z0-9]{32})\._domainkey\.divalhr\.com\.", name)
        return bool(m and value == f"{m.group(1)}.dkim.amazonses.com")
    if rtype == "MX" and name == f"{MAIL_FROM}.":
        return value == MX_TEXT
    if rtype == "TXT" and name == f"{MAIL_FROM}.":
        return value == txt(SPF_TEXT)
    if rtype == "TXT" and name == f"_dmarc.{APEX}.":
        return value == txt(DMARC_TEXT)
    return False


def validate_change_batch(doc: dict) -> None:
    changes = doc.get("Changes") if isinstance(doc, dict) else None
    if not changes or len(changes) > 12 or set(doc) - {"Comment", "Changes"}:
        raise Refusal("the change batch is malformed")
    seen = set()
    for change in changes:
        record = change.get("ResourceRecordSet", {})
        values = [r.get("Value") for r in record.get("ResourceRecords", [])]
        key = (record.get("Name"), record.get("Type"))
        if change.get("Action") != "CREATE" or key in seen or not allowed_record(key[0] or "", key[1] or "", values, record.get("TTL")):
            raise Refusal("the change batch holds a record that is not on the exact allow-list")
        seen.add(key)


def validate_account_payload(doc: dict) -> None:
    contacts = doc.get("AdditionalContactEmailAddresses", [])
    expected = {"MailType", "WebsiteURL", "ContactLanguage", "UseCaseDescription", "AdditionalContactEmailAddresses", "ProductionAccessEnabled"}
    if (
        set(doc) != expected
        or doc["MailType"] != "TRANSACTIONAL"
        or doc["WebsiteURL"] != WEBSITE_URL
        or doc["ContactLanguage"] != "EN"
        or doc["UseCaseDescription"] != USE_CASE
        or doc["ProductionAccessEnabled"] is not True
        or len(contacts) != 1
        or not CONTACT.fullmatch(contacts[0])
    ):
        raise Refusal("the production-access request does not match the approved transactional-mail request")


def clean_contact(value: str) -> str:
    if (
        not CONTACT.fullmatch(value or "")
        or len(value) > 254
        or "hr-dev" in value
        or "example" in value.lower()
        or value.lower().endswith((".test", ".invalid", ".local"))
    ):
        raise Refusal("OPS_SES_CONTACT must be one real monitored address (no test or example domain)")
    return value


def desired_records(acm_pairs: list, dkim_tokens: list) -> list:
    records = []
    for name, value in acm_pairs:
        records.append((name, "CNAME", value))
    for token in dkim_tokens:
        records.append((f"{token}._domainkey.{APEX}.", "CNAME", f"{token}.dkim.amazonses.com"))
    records.append((f"{MAIL_FROM}.", "MX", MX_TEXT))
    records.append((f"{MAIL_FROM}.", "TXT", txt(SPF_TEXT)))
    records.append((f"_dmarc.{APEX}.", "TXT", txt(DMARC_TEXT)))
    for name, rtype, value in records:
        if not allowed_record(name, rtype, [value], 300):
            raise Refusal("AWS returned a validation or DKIM value outside the approved shape")
    return records


def norm_value(rtype: str, value: str) -> str:
    value = value.strip()
    if rtype == "TXT":
        return value.strip('"')
    return value.lower().rstrip(".")


# ---- the AWS client ----------------------------------------------------------------------------
class Aws:
    def __init__(self, region: str, state_dir: Path | None) -> None:
        self.region = region
        self.state_dir = state_dir
        self.reads: dict = {}
        self.writes: dict = {}

    def _run(self, service: str, operation: str, args, write: bool):
        check_op(service, operation, args, write, self.state_dir)
        cmd = ["aws", service, operation, "--region", self.region, "--output", "json", *args]
        status, data = "error", {}
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, env=dict(child_env(), AWS_PAGER=""), check=False)
        except FileNotFoundError as err:
            raise Refusal("the AWS CLI (aws) is not installed") from err
        except subprocess.TimeoutExpired:
            proc = None
        if proc is not None:
            if proc.returncode == 0:
                try:
                    data = json.loads(proc.stdout) if proc.stdout.strip() else {}
                    status = "ok" if isinstance(data, dict) else "error"
                except json.JSONDecodeError:
                    status = "error"
            elif DENIED.search(proc.stderr):
                status = "denied"
            elif EXISTS.search(proc.stderr):
                status = "exists"
            elif NOT_FOUND.search(proc.stderr):
                status = "notfound"
            # stderr is classified and dropped: it can carry identifiers and is never printed.
        table = self.writes if write else self.reads
        row = table.setdefault(f"{service} {operation}", {})
        row[status] = row.get(status, 0) + 1
        return status, data if status == "ok" else {}

    def read(self, service: str, operation: str, *args: str):
        return self._run(service, operation, args, False)

    def write(self, service: str, operation: str, *args: str):
        return self._run(service, operation, args, True)


# ---- public DNS (read-only lookups) ----------------------------------------------------------------
def dig(rtype: str, name: str, server: str | None = None, extra=()) -> str | None:
    cmd = ["dig", "+time=5", "+tries=2", *extra]
    if server:
        cmd.append(f"@{server}")
    cmd += [name, rtype]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=40, env=child_env(), check=False)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    return proc.stdout if proc.returncode == 0 else None


def dig_short(rtype: str, name: str, server: str | None = None) -> list | None:
    out = dig(rtype, name, server, ("+short",))
    return None if out is None else [line.strip() for line in out.splitlines() if line.strip()]


# ---- state, ledger, evidence -----------------------------------------------------------------------
class State:
    def __init__(self, directory: Path, binding: dict, region: str) -> None:
        self.dir = directory
        self.path = directory / "state.json"
        if self.path.exists():
            self.data = json.loads(self.path.read_text(encoding="utf-8"))
            for key, expected in (("commit", binding["commit"]), ("tree", binding["tree"]), ("region", region), ("domain", APEX)):
                if self.data.get(key) != expected:
                    raise Refusal("the state directory is bound to a different commit, region or domain")
        else:
            self.data = {
                "schema": SCHEMA, "commit": binding["commit"], "tree": binding["tree"], "region": region, "domain": APEX,
                "created": iso(now_utc()), "stages": {}, "intents": {}, "private": {}, "fingerprints": {},
                "counts": {"created": {}, "resumed": {}}, "approvals": [],
            }
        self.save()

    def save(self) -> None:
        tmp = self.path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(self.data, indent=2, sort_keys=True) + "\n")
        os.replace(tmp, self.path)

    def intent(self, key: str) -> None:
        self.data["intents"].setdefault(key, {"status": "intent", "at": iso(now_utc())})
        self.save()

    def confirm(self, key: str, private: str | None = None, value: str | None = None) -> None:
        self.data["intents"].setdefault(key, {"at": iso(now_utc())})["status"] = "confirmed"
        if private and value:
            self.data["private"][private] = value
            self.data["fingerprints"][private] = fp(value)
        self.save()

    def has_intent(self, key: str) -> bool:
        return key in self.data["intents"]

    def count(self, kind: str, key: str, amount: int = 1) -> None:
        row = self.data["counts"][kind]
        row[key] = row.get(key, 0) + amount
        self.save()

    def stage(self, name: str) -> str:
        return self.data["stages"].get(name, {}).get("status", "NOT_RUN")

    def set_stage(self, name: str, status: str) -> None:
        self.data["stages"][name] = {"status": status, "at": iso(now_utc())}
        self.save()


def ensure_dir(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = path.stat()
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        path.chmod(0o700)
        if stat.S_IMODE(path.stat().st_mode) != 0o700:
            raise Refusal("the state directory must be mode 0700 and owned by the operator")


def approval_hash(approval: str) -> str:
    return sha("divalhr-ops-002|" + approval)


class Run:
    def __init__(self, args: argparse.Namespace, stage: str) -> None:
        self.args, self.stage = args, stage
        self.binding = bind(args)
        root = Path(args.state_root) if args.state_root else REPO / "preflight-evidence" / "dns-email"
        self.root = root
        ensure_dir(root)
        self.ledger = root / "approvals"
        ensure_dir(self.ledger)
        self.dir = root / f"{self.binding['commit'][:12]}-{args.region}"
        ensure_dir(self.dir)
        self.state = State(self.dir, self.binding, args.region)
        self.aws = Aws(args.region, self.dir)
        self.red = _shared.Redactor()
        self.red.literals = set()
        self.approval = OPERATOR["approval"]
        self.consumed = False
        self.results: list = []
        self.started = now_utc()
        self.red.learn(*[v for v in self.state.data["private"].values()])
        if stage in NEEDS_APPROVAL:
            self.check_approval()
        for needed in PREREQ[stage]:
            if self.state.stage(needed) != "DONE":
                raise Refusal(f"stage {needed} must be DONE before {stage} (run it first)")

    def check_approval(self) -> None:
        if not APPROVAL.fullmatch(self.approval):
            raise Refusal("OPS_APPROVAL is required: the operator's one-run approval reference")
        if (self.ledger / approval_hash(self.approval)).exists():
            raise Refusal("this approval was already consumed by an earlier run; a new approval is required")

    def consume(self) -> None:
        """Called before the first write of a mutating stage: one approval, one run."""
        if self.consumed:
            return
        if self.stage not in MUTATING:
            raise Refusal("a read-only stage cannot write")
        self.check_approval()
        marker = self.ledger / approval_hash(self.approval)
        try:
            fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError as err:
            raise Refusal("this approval was already consumed by an earlier run; a new approval is required") from err
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(f"{self.binding['commit']} {self.args.region} {self.stage} {iso(now_utc())}\n")
        self.state.data["approvals"].append(approval_hash(self.approval)[:12])
        self.state.save()
        self.consumed = True

    def write(self, service: str, operation: str, *args: str):
        self.consume()
        return self.aws.write(service, operation, *args)

    def add(self, key: str, title: str, status: str, note: str = "", blocking: bool | None = None) -> None:
        if status not in STATUSES:
            raise ValueError(status)
        bad = status in {"FAIL", "FOREIGN", "AMBIGUOUS", "CONFLICT", "MISMATCH", "TIMEOUT", "DENIED", "UNKNOWN", "INCOMPLETE", "ABSENT"}
        self.results.append({"id": key, "title": title, "status": status, "note": note, "blocking": bad if blocking is None else blocking})


def bind(args: argparse.Namespace) -> dict:
    if args.region != REGION or effective_region() != REGION:
        raise Refusal("the region must be exactly us-east-1, explicitly and as the effective AWS CLI region; nothing was called")
    if any(name.startswith("AWS_ENDPOINT_URL") for name in os.environ):
        raise Refusal("an AWS endpoint override is set; only the real AWS endpoints are used")
    binding = _shared.checkout_binding(args.commit)
    if git_value("status", "--porcelain", "--untracked-files=all", "--", "docs/OPS-PRODUCTION-DNS-EMAIL.md"):
        raise Refusal("untracked or modified files exist under the production paths; use a clean checkout")
    binding["tool_sha256"] = hashlib.sha256((HERE / "dns-email.py").read_bytes()).hexdigest()
    binding["shared_sha256"] = hashlib.sha256((HERE / "preflight.py").read_bytes()).hexdigest()
    return binding


# ---- discovery -------------------------------------------------------------------------------------------
def caller_reference() -> str:
    return "divalhr-ops-002-" + sha(f"{APEX}|{REGION}")[:24]


def idempotency_token(commit: str) -> str:
    return sha(f"divalhr-ops-002|{commit}|{REGION}")[:32]


def check_identity(run: Run) -> bool:
    status, data = run.aws.read("sts", "get-caller-identity")
    account = str(data.get("Account", "")) if status == "ok" else ""
    if re.fullmatch(r"\d{12}", account):
        run.red.learn(account, str(data.get("Arn", "")), str(data.get("UserId", "")))
        run.add("identity", "STS caller identity is valid", "PASS", "the account id and ARN are never recorded")
        return True
    run.add("identity", "STS caller identity is valid", "FAIL", "the caller identity could not be read", True)
    return False


def zone_of(run: Run):
    """('ABSENT'|'OURS'|'FOREIGN'|'AMBIGUOUS', zone id or None)."""
    status, data = run.aws.read("route53", "list-hosted-zones-by-name", "--dns-name", APEX, "--max-items", "20")
    if status != "ok":
        return "UNKNOWN", None
    zones = [z for z in data.get("HostedZones", []) if str(z.get("Name", "")).lower() == f"{APEX}."]
    if not zones:
        return "ABSENT", None
    public = [z for z in zones if not z.get("Config", {}).get("PrivateZone")]
    if len(zones) != 1 or len(public) != 1:
        return "AMBIGUOUS", None
    zone = public[0]
    zid = str(zone.get("Id", "")).removeprefix("/hostedzone/")
    if not ZONE_ID.fullmatch(zid):
        return "AMBIGUOUS", None
    run.red.learn(zid, str(zone.get("Id", "")))
    known = run.state.data["fingerprints"].get("zone_id")
    if zone.get("CallerReference") != caller_reference() or (known and known != fp(zid)):
        return "FOREIGN", zid
    return "OURS", zid


def names_of(cert: dict) -> set:
    return {str(cert.get("DomainName", "")).lower(), *[str(n).lower() for n in cert.get("SubjectAlternativeNames", [])]} - {""}


def certificate_of(run: Run):
    """('ABSENT'|'OURS'|'FOREIGN'|'AMBIGUOUS'|'UNKNOWN', arn, certificate)."""
    status, data = run.aws.read(
        "acm", "list-certificates", "--includes",
        "keyTypes=RSA_1024,RSA_2048,RSA_3072,RSA_4096,EC_prime256v1,EC_secp384r1,EC_secp521r1",
        "--certificate-statuses", "PENDING_VALIDATION", "ISSUED", "INACTIVE", "EXPIRED", "VALIDATION_TIMED_OUT", "REVOKED", "FAILED",
    )
    if status != "ok":
        return "UNKNOWN", None, {}
    arns = [str(c.get("CertificateArn", "")) for c in data.get("CertificateSummaryList", [])]
    if len(arns) > 100:
        return "AMBIGUOUS", None, {}
    related = []
    for arn in arns:
        if not CERT_ARN.fullmatch(arn):
            return "UNKNOWN", None, {}
        run.red.learn(arn)
        st, detail = run.aws.read("acm", "describe-certificate", "--certificate-arn", arn)
        if st != "ok":
            return "UNKNOWN", None, {}
        cert = detail.get("Certificate", {})
        if any(n == APEX or n.endswith("." + APEX) for n in names_of(cert)):
            related.append((arn, cert))
    if not related:
        return "ABSENT", None, {}
    if len(related) > 1:
        return "AMBIGUOUS", None, {}
    arn, cert = related[0]
    owned = run.state.has_intent("acm") and names_of(cert) == set(CERT_NAMES)
    known = run.state.data["fingerprints"].get("cert_arn")
    if not owned or (known and known != fp(arn)):
        return "FOREIGN", arn, cert
    return "OURS", arn, cert


def identity_of(run: Run, name: str):
    status, data = run.aws.read("sesv2", "get-email-identity", "--email-identity", name)
    if status == "notfound":
        return "ABSENT", {}
    if status != "ok":
        return "UNKNOWN", {}
    if name == APEX and run.state.has_intent("ses_identity"):
        return "OURS", data
    return "FOREIGN", data


def public_facts(run: Run) -> None:
    counts = {}
    for label, name in (("apex", APEX), ("www", WWW), ("app", APP)):
        row = {}
        for rtype in ("NS", "SOA", "A", "AAAA", "CNAME", "MX", "TXT", "CAA"):
            lines = dig_short(rtype, name, "1.1.1.1")
            row[rtype] = None if lines is None else len(lines)
        counts[label] = row
    run.state.data["public_facts"] = counts
    unknown = any(v is None for row in counts.values() for v in row.values())
    total = sum(v or 0 for row in counts.values() for v in row.values())
    run.add(
        "public_dns", "Public NS, SOA, A, AAAA, CNAME, MX, TXT and CAA facts were inspected",
        "UNKNOWN" if unknown else "INFO",
        "a lookup could not be made; no value is recorded" if unknown else f"{total} public records seen; values are never recorded and none are copied",
        False,
    )


def discover(run: Run) -> dict:
    zone, zid = zone_of(run)
    cert, arn, certificate = certificate_of(run)
    ident, ident_data = identity_of(run, APEX)
    mail, _ = identity_of(run, MAIL_FROM)
    found = {"zone": zone, "zone_id": zid, "cert": cert, "arn": arn, "certificate": certificate, "identity": ident, "identity_data": ident_data}
    run.add("hosted_zone", "Public hosted zone for the commercial domain", zone, "none yet: it will be created" if zone == "ABSENT" else "the workflow's own zone, resumed" if zone == "OURS" else "an existing or ambiguous zone: stop", zone not in ("ABSENT", "OURS"))
    run.add("certificate", "ACM certificate for the three exact names", cert, "none yet: it will be requested" if cert == "ABSENT" else "the workflow's own certificate, resumed" if cert == "OURS" else "an existing, unrelated or ambiguous certificate: stop", cert not in ("ABSENT", "OURS"))
    run.add("ses_identity", "SES sending identity for the commercial domain", ident, "none yet: it will be created" if ident == "ABSENT" else "the workflow's own identity, resumed" if ident == "OURS" else "an existing identity the workflow did not create: stop", ident not in ("ABSENT", "OURS"))
    run.add("ses_mail_from_identity", "No separate SES identity for the MAIL FROM subdomain", "PASS" if mail == "ABSENT" else "FOREIGN", "", mail != "ABSENT")
    if zone == "OURS":
        status, data = run.aws.read("route53", "list-resource-record-sets", "--hosted-zone-id", zid)
        existing = data.get("ResourceRecordSets", []) if status == "ok" else None
        conflict = existing is None
        if existing is not None:
            for rrset in existing:
                name, rtype = str(rrset.get("Name", "")).lower().replace("\\052", "*"), rrset.get("Type")
                values = [r.get("Value", "") for r in rrset.get("ResourceRecords", [])]
                if name == f"{APEX}." and rtype in ("NS", "SOA"):
                    continue
                if not allowed_record(name, rtype, [v for v in values], 300):
                    conflict = True
        found["records"] = existing
        run.add("zone_records", "The zone holds only the workflow's approved records", "CONFLICT" if conflict else "CLEAN", "an unexpected record exists: stop, nothing is overwritten" if conflict else "", conflict)
    return found


def stage_blocked(run: Run) -> bool:
    return any(r["blocking"] for r in run.results)


# ---- stages ----------------------------------------------------------------------------------------------------
def stage_inspect(run: Run) -> None:
    if check_identity(run):
        run.red.learn()
        discover(run)
        public_facts(run)
    run.state.data["approval_bound"] = approval_hash(run.approval)[:12]


def acm_validation_pairs(cert: dict):
    pairs, names = [], set()
    for option in cert.get("DomainValidationOptions", []):
        record = option.get("ResourceRecord") or {}
        if option.get("DomainName", "").lower() in CERT_NAMES and record.get("Type") == "CNAME":
            pairs.append((str(record.get("Name", "")).lower(), str(record.get("Value", "")).lower()))
            names.add(option["DomainName"].lower())
    return pairs if names == set(CERT_NAMES) and len({p[0] for p in pairs}) == 3 else None


def poll(run: Run, fn, seconds: int, interval: int):
    deadline = time.monotonic() + max(seconds, 0)
    while True:
        outcome = fn()
        if outcome is not None or time.monotonic() >= deadline:
            return outcome
        time.sleep(max(interval, 0))


def stage_prepare(run: Run) -> None:
    if not check_identity(run):
        return
    found = discover(run)
    if stage_blocked(run):
        return
    state = run.state
    created, resumed = [], []
    # 1. hosted zone
    zid = found["zone_id"]
    if found["zone"] == "ABSENT":
        state.intent("zone")
        state.data["charge_start"] = {"utc": iso(now_utc()), "local": datetime.datetime.now().astimezone().isoformat(timespec="seconds")}
        status, data = run.write("route53", "create-hosted-zone", "--name", APEX, "--caller-reference", caller_reference())
        zone_id = str(data.get("HostedZone", {}).get("Id", "")).removeprefix("/hostedzone/") if status == "ok" else ""
        if status == "exists":
            zone_id = zone_of(run)[1] or ""
        if not ZONE_ID.fullmatch(zone_id):
            return run.add("zone_create", "Public hosted zone was created", "FAIL", "the zone could not be created", True)
        zid = zone_id
        run.red.learn(zid)
        state.confirm("zone", "zone_id", zid)
        state.count("created", "hosted_zone")
        created.append("hosted_zone")
    else:
        state.confirm("zone", "zone_id", zid)
        state.count("resumed", "hosted_zone")
        resumed.append("hosted_zone")
    status, data = run.aws.read("route53", "get-hosted-zone", "--id", zid)
    servers = [str(n).lower().rstrip(".") for n in data.get("DelegationSet", {}).get("NameServers", [])] if status == "ok" else []
    if len(servers) != 4 or not all(NS_HOST.fullmatch(s) for s in servers):
        return run.add("nameservers", "Four Route 53 nameservers were read", "FAIL", "the nameservers could not be read", True)
    run.red.learn(*servers)
    ns_file = run.dir / "nameservers.txt"
    ns_file.write_text("\n".join(sorted(servers)) + "\n", encoding="utf-8")
    ns_file.chmod(0o600)
    run.add("zone", "Public hosted zone", "CREATED" if "hosted_zone" in created else "RESUMED", "the four nameservers are in the operator-local file", False)
    # 2. certificate
    arn, certificate = found["arn"], found["certificate"]
    if found["cert"] == "ABSENT":
        state.intent("acm")
        status, data = run.write(
            "acm", "request-certificate", "--domain-name", APEX, "--subject-alternative-names", WWW, APP,
            "--validation-method", "DNS", "--idempotency-token", idempotency_token(run.binding["commit"]),
        )
        arn = str(data.get("CertificateArn", "")) if status == "ok" else ""
        if not CERT_ARN.fullmatch(arn):
            return run.add("acm_request", "ACM certificate was requested", "FAIL", "the certificate could not be requested", True)
        run.red.learn(arn)
        state.confirm("acm", "cert_arn", arn)
        state.count("created", "certificate")
        created.append("certificate")
    else:
        state.confirm("acm", "cert_arn", arn)
        state.count("resumed", "certificate")
        resumed.append("certificate")

    def validation():
        st, detail = run.aws.read("acm", "describe-certificate", "--certificate-arn", arn)
        pairs = acm_validation_pairs(detail.get("Certificate", {})) if st == "ok" else None
        return pairs

    pairs = poll(run, validation, run.args.poll_seconds, run.args.poll_interval)
    if pairs is None:
        return run.add("acm_records", "ACM validation records are available", "PENDING", "not available yet: run prepare-dns-email again with a new approval", True)
    for name, value in pairs:
        run.red.learn(name, value)
    # 3. SES identity
    tokens = []
    if found["identity"] == "ABSENT":
        state.intent("ses_identity")
        status, data = run.write("sesv2", "create-email-identity", "--email-identity", APEX, "--dkim-signing-attributes", DKIM_KEY_LENGTH)
        if status != "ok":
            return run.add("ses_identity_create", "SES identity was created", "FAIL", "the identity could not be created", True)
        tokens = list(data.get("DkimAttributes", {}).get("Tokens", []))
        state.confirm("ses_identity")
        state.count("created", "ses_identity")
        created.append("ses_identity")
    else:
        state.confirm("ses_identity")
        state.count("resumed", "ses_identity")
        resumed.append("ses_identity")
    status, ident = run.aws.read("sesv2", "get-email-identity", "--email-identity", APEX)
    if status != "ok":
        return run.add("ses_identity_read", "SES identity was read", "FAIL", "the identity could not be read", True)
    tokens = list(ident.get("DkimAttributes", {}).get("Tokens", [])) or tokens
    if len(tokens) != 3 or not all(DKIM_TOKEN.fullmatch(t) for t in tokens):
        return run.add("dkim_tokens", "Three Easy DKIM tokens were read", "FAIL", "unexpected DKIM tokens", True)
    run.red.learn(*tokens)
    # 4. custom MAIL FROM, fail closed
    mail_from = ident.get("MailFromAttributes", {})
    if mail_from.get("MailFromDomain") != MAIL_FROM or mail_from.get("BehaviorOnMxFailure") != "REJECT_MESSAGE":
        state.intent("ses_mail_from")
        status, _ = run.write(
            "sesv2", "put-email-identity-mail-from-attributes", "--email-identity", APEX,
            "--mail-from-domain", MAIL_FROM, "--behavior-on-mx-failure", "REJECT_MESSAGE",
        )
        if status != "ok":
            return run.add("mail_from_put", "Custom MAIL FROM was configured", "FAIL", "the MAIL FROM could not be configured", True)
        state.confirm("ses_mail_from")
        state.count("created", "mail_from")
        created.append("mail_from")
    else:
        state.count("resumed", "mail_from")
        resumed.append("mail_from")
    # 5. DNS records: create only the missing approved ones; never overwrite
    wanted = desired_records(pairs, tokens)
    status, data = run.aws.read("route53", "list-resource-record-sets", "--hosted-zone-id", zid)
    if status != "ok":
        return run.add("zone_records_read", "The zone records were read", "FAIL", "the records could not be read", True)
    existing = {}
    for rrset in data.get("ResourceRecordSets", []):
        existing[(str(rrset.get("Name", "")).lower(), rrset.get("Type"))] = sorted(norm_value(rrset["Type"], r.get("Value", "")) for r in rrset.get("ResourceRecords", []))
    missing = []
    for name, rtype, value in wanted:
        have = existing.get((name, rtype))
        if have is None:
            missing.append((name, rtype, value))
        elif have != [norm_value(rtype, value)]:
            return run.add("zone_records", "The zone holds only the workflow's approved records", "CONFLICT", "an approved name holds a different value: stop, nothing is overwritten", True)
    if missing:
        batch = {
            "Comment": "OPS-PROD-002 approved DNS records",
            "Changes": [
                {"Action": "CREATE", "ResourceRecordSet": {"Name": n, "Type": t, "TTL": 300, "ResourceRecords": [{"Value": v}]}}
                for n, t, v in missing
            ],
        }
        validate_change_batch(batch)
        batch_file = run.dir / "change-batch.json"
        fd = os.open(batch_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(batch))
        state.intent("route53_records")
        status, _ = run.write("route53", "change-resource-record-sets", "--hosted-zone-id", zid, "--change-batch", f"file://{batch_file}")
        batch_file.unlink()
        if status != "ok":
            return run.add("zone_records_write", "The approved DNS records were created", "FAIL", "the records could not be created", True)
        state.confirm("route53_records")
        state.count("created", "dns_records", len(missing))
        created.append(f"dns_records={len(missing)}")
    kept = len(wanted) - len(missing)
    if kept:
        state.count("resumed", "dns_records", kept)
    run.add("dns_records", "Approved validation, DKIM, MAIL FROM and DMARC records exist", "PASS", f"{len(wanted)} records in total, {len(missing)} created now, no apex, web or app address record", False)
    run.add("mail_from", "Custom MAIL FROM subdomain fails closed (REJECT_MESSAGE)", "PASS", "", False)
    run.add("handoff", "Manual registrar nameserver handoff", "PENDING", "the owner replaces the registrar nameservers with the four local values, then runs verify-delegation", False)


def stage_verify_delegation(run: Run) -> None:
    if not check_identity(run):
        return
    zone, zid = zone_of(run)
    if zone != "OURS":
        return run.add("hosted_zone", "Public hosted zone for the commercial domain", zone if zone in ("ABSENT", "AMBIGUOUS", "FOREIGN") else "UNKNOWN", "", True)
    status, data = run.aws.read("route53", "get-hosted-zone", "--id", zid)
    servers = sorted(str(n).lower().rstrip(".") for n in data.get("DelegationSet", {}).get("NameServers", [])) if status == "ok" else []
    if len(servers) != 4:
        return run.add("nameservers", "Four Route 53 nameservers were read", "FAIL", "", True)
    run.red.learn(*servers)
    verdicts = []
    for resolver in ("1.1.1.1", "8.8.8.8"):
        lines = dig_short("NS", APEX, resolver)
        got = None if lines is None else sorted(l.lower().rstrip(".") for l in lines)
        verdicts.append("UNKNOWN" if got is None else "MATCH" if got == servers else "MISMATCH")
    delegation = "MATCH" if verdicts == ["MATCH", "MATCH"] else "UNKNOWN" if "UNKNOWN" in verdicts else "MISMATCH"
    run.add("delegation", "Public delegation matches the Route 53 zone", delegation, "both public resolvers answered with exactly the four zone nameservers" if delegation == "MATCH" else "the public nameservers do not match the zone yet: change them at the registrar and wait", delegation != "MATCH")
    out = dig("SOA", APEX, servers[0], ("+norecurse", "+noall", "+comments", "+answer"))
    authoritative = bool(out and re.search(r"flags:[^;\n]*\baa\b", out) and "SOA" in out)
    run.add("soa", "SOA is answered authoritatively by Route 53", "PASS" if authoritative else "FAIL", "", not authoritative)


def ses_state(run: Run) -> dict:
    status, ident = run.aws.read("sesv2", "get-email-identity", "--email-identity", APEX)
    if status != "ok":
        return {"read": False}
    mail_from = ident.get("MailFromAttributes", {})
    return {
        "read": True,
        "identity": bool(ident.get("VerifiedForSendingStatus")),
        "dkim": ident.get("DkimAttributes", {}).get("Status") == "SUCCESS",
        "mail_from": mail_from.get("MailFromDomainStatus") == "SUCCESS" and mail_from.get("MailFromDomain") == MAIL_FROM,
        "fail_closed": mail_from.get("BehaviorOnMxFailure") == "REJECT_MESSAGE",
    }


def add_ses_results(run: Run, s: dict) -> bool:
    ready = s.get("read") and s["identity"] and s["dkim"] and s["mail_from"] and s["fail_closed"]
    if not s.get("read"):
        run.add("ses_identity", "SES identity, DKIM and custom MAIL FROM", "UNKNOWN", "the identity could not be read", True)
        return False
    run.add("ses_identity", "SES identity is verified for sending", "VERIFIED" if s["identity"] else "PENDING", "", not s["identity"])
    run.add("ses_dkim", "Easy DKIM", "SUCCESS" if s["dkim"] else "PENDING", "", not s["dkim"])
    run.add("ses_mail_from", "Custom MAIL FROM status", "SUCCESS" if s["mail_from"] else "PENDING", "", not s["mail_from"])
    run.add("ses_fail_closed", "MAIL FROM rejects on MX failure", "PASS" if s["fail_closed"] else "FAIL", "", not s["fail_closed"])
    return bool(ready)


def production_access(run: Run) -> str:
    status, data = run.aws.read("sesv2", "get-account")
    if status != "ok":
        return "UNKNOWN"
    if data.get("ProductionAccessEnabled"):
        return "APPROVED"
    review = str(data.get("Details", {}).get("ReviewDetails", {}).get("Status", "")).upper()
    return {"PENDING": "PENDING", "GRANTED": "APPROVED", "DENIED": "DENIED", "FAILED": "DENIED"}.get(review, "ABSENT")


def access_status(run: Run, current: str) -> str:
    """AWS is the authority; a local record only explains an account that shows no request yet.
    - confirmed local write, account still shows nothing: SUBMITTED (the review has not appeared yet)
    - local intent without confirmation, account shows nothing: UNKNOWN (delivery uncertain; never resent)
    - no local record, account shows nothing: ABSENT"""
    if current != "ABSENT":
        return current
    record = run.state.data["intents"].get("ses_account")
    if not record:
        return "ABSENT"
    return "SUBMITTED" if record.get("status") == "confirmed" else "UNKNOWN"


def stage_submit(run: Run) -> None:
    if not check_identity(run):
        return
    contact = OPERATOR["contact"]
    state = run.state
    current = production_access(run)
    if contact:
        run.red.learn(clean_contact(contact))
    if current == "UNKNOWN":
        return run.add("production_access", "SES production access", "UNKNOWN", "the account could not be read", True)
    shown = access_status(run, current)
    if shown == "UNKNOWN":
        return run.add(
            "production_access", "SES production access", "UNKNOWN",
            "delivery uncertain; do not resubmit without a new architecture decision", True,
        )
    if shown != "ABSENT":
        return run.add("production_access", "SES production access", shown, "never resubmitted by this workflow", shown == "DENIED")
    clean_contact(contact)

    def ready():
        s = ses_state(run)
        return s if s.get("read") and s["identity"] and s["dkim"] and s["mail_from"] and s["fail_closed"] else None

    s = poll(run, ready, run.args.poll_seconds, run.args.poll_interval)
    if s is None:
        add_ses_results(run, ses_state(run))
        return run.add("production_access", "SES production access was submitted", "PENDING", "not submitted: the identity, DKIM and MAIL FROM are not ready yet", True)
    payload = {
        "MailType": "TRANSACTIONAL", "WebsiteURL": WEBSITE_URL, "ContactLanguage": "EN", "UseCaseDescription": USE_CASE,
        "AdditionalContactEmailAddresses": [contact], "ProductionAccessEnabled": True,
    }
    validate_account_payload(payload)
    path = run.dir / "account-details.json"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(payload))
    run.red.learn(USE_CASE)
    state.intent("ses_account")
    try:
        status, _ = run.write("sesv2", "put-account-details", "--cli-input-json", f"file://{path}")
    finally:
        path.unlink()
    if status != "ok":
        return run.add("production_access", "SES production access was submitted", "UNKNOWN", "the request could not be confirmed; it is not repeated automatically", True)
    state.confirm("ses_account")
    state.count("created", "production_access_request")
    run.add("production_access", "SES production access was submitted once", "SUBMITTED", "transactional mail, English, low volume", False)


def stage_verify(run: Run) -> None:
    if not check_identity(run):
        return
    zone, zid = zone_of(run)
    run.add("hosted_zone", "Public hosted zone", zone if zone != "OURS" else "RESUMED", "", zone != "OURS")

    def issued():
        status, arn_cert, cert = certificate_of(run)
        if status != "OURS":
            return {"status": status}
        return {"status": "OURS", "cert": cert} if cert.get("Status") == "ISSUED" else None

    outcome = poll(run, issued, run.args.poll_seconds, run.args.poll_interval)
    if outcome is None:
        run.add("acm", "ACM certificate status", "TIMEOUT", "not ISSUED within the bounded wait; nothing is recreated", True)
    elif outcome["status"] != "OURS":
        run.add("acm", "ACM certificate status", outcome["status"] if outcome["status"] in ("ABSENT", "AMBIGUOUS", "FOREIGN") else "UNKNOWN", "", True)
    else:
        exact = names_of(outcome["cert"]) == set(CERT_NAMES)
        run.add("acm_names", "Certificate covers exactly the three names, no wildcard", "PASS" if exact else "FAIL", "", not exact)
        run.add("acm", "ACM certificate status", "ISSUED", "", False)
    s = ses_state(run)
    add_ses_results(run, s)
    for key, title, name, rtype, expected in (
        ("dmarc_public", "Public DMARC record matches the approved policy", f"_dmarc.{APEX}", "TXT", DMARC_TEXT),
        ("mail_from_spf", "Public MAIL FROM SPF record matches", MAIL_FROM, "TXT", SPF_TEXT),
        ("mail_from_mx", "Public MAIL FROM MX record matches", MAIL_FROM, "MX", MX_TEXT),
    ):
        lines = dig_short(rtype, name, "1.1.1.1")
        if lines is None:
            run.add(key, title, "UNKNOWN", "the lookup could not be made", True)
        else:
            ok = [norm_value(rtype, l) for l in lines] == [norm_value(rtype, expected)] or norm_value(rtype, expected) in [norm_value(rtype, l) for l in lines]
            run.add(key, title, "PASS" if ok else "FAIL", "the value is never recorded", not ok)
    access = production_access(run)
    access = access_status(run, access)
    note = {
        "ABSENT": "no production-access request exists: the authorized request has not been submitted",
        "UNKNOWN": "delivery of the request is uncertain; do not resubmit without a new architecture decision",
    }.get(access, "approval is external; a pending request is not a blocker")
    run.add("production_access", "SES production-access status", access, note, access in ("ABSENT", "DENIED", "UNKNOWN"))


STAGE_FN = {
    "inspect": stage_inspect,
    "prepare-dns-email": stage_prepare,
    "verify-delegation": stage_verify_delegation,
    "submit-ses-production-access": stage_submit,
    "verify": stage_verify,
}


# ---- evidence -----------------------------------------------------------------------------------------------------------
def render_markdown(doc: dict) -> str:
    lines = [
        f"# OPS-PROD-002: production DNS, ACM and SES identity, stage `{doc['stage']}`",
        "",
        f"- Approved release commit: `{doc['commit']}` (tree `{doc['tree']}`, clean checkout, on origin/main)",
        f"- Tool checksum (dns-email.py sha256): `{doc['tool_sha256']}`",
        f"- Region: `{doc['region']}`; timestamp (UTC): `{doc['timestamp']}`",
        f"- Stage result: **{doc['stage_result']}**",
        f"- Hosted-zone charge start (UTC): `{doc['charge_start_utc']}`; standing charge: {doc['standing_charge']}",
        "",
        f"**{STATEMENT}**",
        "",
        "## Stages",
        "",
    ]
    lines += [f"- `{name}`: {status}" for name, status in doc["stages"].items()]
    lines += ["", "## Results", "", "| Check | Result | Note |", "| --- | --- | --- |"]
    lines += [f"| {r['title']} | {r['status']}{' (blocks)' if r['blocking'] else ''} | {r['note']} |" for r in doc["results"]]
    lines += ["", "## Created and resumed (counts)", ""]
    lines += [f"- created `{k}`: {v}" for k, v in sorted(doc["counts"]["created"].items())] or ["- created: none"]
    lines += [f"- resumed `{k}`: {v}" for k, v in sorted(doc["counts"]["resumed"].items())] or ["- resumed: none"]
    lines += ["", "## AWS operations (name and counts only)", ""]
    for kind in ("read", "write"):
        lines += [f"- {kind} `{n}` ({row})" for n, row in doc["operations"][kind].items()] or [f"- {kind}: none"]
    lines += ["", STATEMENT, ""]
    return "\n".join(lines)


def build_doc(run: Run, result: str) -> dict:
    state = run.state
    charge = state.data.get("charge_start", {})
    stages = {name: state.stage(name) for name in STAGES}
    return {
        "schema": SCHEMA,
        "tool": "ops/production/dns-email.py",
        "stage": run.stage,
        "commit": run.binding["commit"],
        "tree": run.binding["tree"],
        "tool_sha256": run.binding["tool_sha256"],
        "shared_sha256": run.binding["shared_sha256"],
        "checkout": "clean",
        "region": run.args.region,
        "timestamp": iso(now_utc()),
        "stage_result": result,
        "stages": stages,
        "results": run.results,
        "counts": state.data["counts"],
        "charge_start_utc": charge.get("utc", "not started"),
        "charge_start_local": charge.get("local", "not started"),
        "standing_charge": "about USD 0.50 per month for the hosted zone, plus query charges",
        "operations": {
            "read": {n: ", ".join(f"{k} {v}" for k, v in sorted(r.items())) for n, r in sorted(run.aws.reads.items())},
            "write": {n: ", ".join(f"{k} {v}" for k, v in sorted(r.items())) for n, r in sorted(run.aws.writes.items())},
        },
        "statement": STATEMENT,
    }


def violations(red, text: str) -> list:
    found = [name for name, pattern in SCRUB.items() if pattern.search(text)]
    if any(lit in text for lit in red.literals):
        found.append("value seen during the run")
    return found


def write_evidence(run: Run, doc: dict) -> Path:
    body_json = json.dumps(doc, indent=2, sort_keys=True) + "\n"
    body_md = render_markdown(doc)
    for text in (body_json, body_md):
        bad = violations(run.red, text)
        if bad:
            raise Refusal("the evidence failed the redaction check (" + ", ".join(sorted(set(bad))) + "); nothing was written")
    ensure_dir(run.dir / "evidence")
    base = f"{now_utc().strftime('%Y%m%dT%H%M%SZ')}-{run.stage}"
    out, serial = run.dir / "evidence" / base, 1
    while out.exists():  # two runs of one stage in the same second never overwrite each other
        serial += 1
        out = run.dir / "evidence" / f"{base}-{serial}"
    out.mkdir(mode=0o700, exist_ok=False)
    sums = []
    for name, text in (("report.json", body_json), ("report.md", body_md)):
        (out / name).write_text(text, encoding="utf-8")
        sums.append(f"{hashlib.sha256(text.encode('utf-8')).hexdigest()}  {name}")
    (out / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="utf-8")
    for name in ("report.json", "report.md", "SHA256SUMS"):
        (out / name).chmod(stat.S_IRUSR)
    return out


def check_evidence(directory: Path, expect_commit: str | None = None) -> list:
    problems: list = []
    expected = {"report.json", "report.md", "SHA256SUMS"}
    present = {p.name for p in directory.iterdir()} if directory.is_dir() else set()
    if present != expected:
        return [f"the directory must hold exactly {sorted(expected)}"]
    listed = {}
    for line in (directory / "SHA256SUMS").read_text(encoding="utf-8").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  (report\.json|report\.md)", line)
        if not match:
            return ["SHA256SUMS has an unexpected line"]
        listed[match.group(2)] = match.group(1)
    if set(listed) != {"report.json", "report.md"}:
        return ["SHA256SUMS must list report.json and report.md"]
    for name, digest in listed.items():
        if hashlib.sha256((directory / name).read_bytes()).hexdigest() != digest:
            problems.append(f"{name}: checksum mismatch")
    if problems:
        return problems
    texts = {n: (directory / n).read_text(encoding="utf-8") for n in ("report.json", "report.md")}
    for name, text in texts.items():
        if STATEMENT not in text:
            problems.append(f"{name}: the statement is missing")
        for found in violations(_shared.Redactor(), text):
            problems.append(f"{name}: redaction pattern {found}")
    try:
        doc = json.loads(texts["report.json"])
        if doc.get("schema") != SCHEMA or doc.get("statement") != STATEMENT or doc.get("stage") not in STAGES:
            problems.append("report.json: unknown schema, stage or statement")
        if any(r["status"] not in STATUSES for r in doc["results"]):
            problems.append("report.json: unknown status")
        blockers = [r["id"] for r in doc["results"] if r["blocking"]]
        if (doc["stage_result"] == "DONE") != (not blockers) or doc["stage_result"] not in ("DONE", "BLOCKED"):
            problems.append("report.json: the stage result does not match the blockers")
        if not SHA40.fullmatch(str(doc.get("commit", ""))) or not SHA40.fullmatch(str(doc.get("tree", ""))) or doc.get("checkout") != "clean":
            problems.append("report.json: the evidence is not bound to a commit and tree from a clean checkout")
        if not re.fullmatch(r"[0-9a-f]{64}", str(doc.get("tool_sha256", ""))):
            problems.append("report.json: the tool checksum is missing")
        if expect_commit and doc.get("commit") != expect_commit:
            problems.append("report.json: the evidence was produced at a different commit than expected")
        stages = doc.get("stages", {})
        for stage, needs in PREREQ.items():
            if stages.get(stage) == "DONE" and any(stages.get(n) != "DONE" for n in needs):
                problems.append(f"report.json: stage {stage} is DONE without its prerequisites")
        if any(stages.get(s) not in ("DONE", "BLOCKED", "NOT_RUN") for s in STAGES):
            problems.append("report.json: an unknown stage status")
        if doc["operations"].get("write") and doc["stage"] not in MUTATING:
            problems.append("report.json: a read-only stage recorded a write")
        for name in doc["operations"].get("write", {}):
            if tuple(name.split(" ")) not in WRITES:
                problems.append("report.json: a write operation outside the allow-list")
    except (KeyError, ValueError, TypeError):
        problems.append("report.json: not a valid report")
    return problems


# ---- entry point -------------------------------------------------------------------------------------------------------------
def run_stage(args: argparse.Namespace) -> int:
    run = Run(args, args.command)
    try:
        STAGE_FN[args.command](run)
    except Refusal:
        raise
    result = "BLOCKED" if stage_blocked(run) else "DONE"
    run.state.set_stage(args.command, result)
    out = write_evidence(run, build_doc(run, result))
    print(f"{args.command}: {result}")
    for r in run.results:
        if r["blocking"]:
            print(f"  BLOCKER {r['id']}: {r['status']}")
    if args.command == "prepare-dns-email" and (run.dir / "nameservers.txt").exists():
        print(f"nameservers (operator-local, not for GitHub): {run.dir / 'nameservers.txt'}")
        print("MANUAL STEP: at the registrar, replace the nameservers with the four values in that file, wait, then run verify-delegation.")
    print(f"evidence: {out}")
    print(STATEMENT)
    return EXIT_BLOCKED if result == "BLOCKED" else EXIT_OK


def main(argv: list) -> int:
    parser = argparse.ArgumentParser(description="OPS-PROD-002 production DNS, ACM and SES identity")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in STAGES:
        p = sub.add_parser(name)
        p.add_argument("--region")
        p.add_argument("--commit")
        p.add_argument("--state-root")
        p.add_argument("--poll-seconds", type=int, default=DEFAULT_POLL.get(name, 0), help="bounded wait for AWS to reach a state; never recreates")
        p.add_argument("--poll-interval", type=int, default=30)
    check = sub.add_parser("check-evidence")
    check.add_argument("directory")
    check.add_argument("--expect-commit")
    sub.add_parser("operations")
    args = parser.parse_args(argv)
    capture_operator_env()
    try:
        if args.command == "operations":
            for service, operation in sorted(READS):
                print(f"read  {service} {operation}")
            for service, operation in sorted(WRITES):
                print(f"write {service} {operation}")
            return EXIT_OK
        if args.command == "check-evidence":
            problems = check_evidence(Path(args.directory), args.expect_commit)
            for problem in problems:
                print(f"FAIL: {problem}")
            print("evidence verified: checksums, redaction, statement and stage transitions intact" if not problems else "evidence NOT verified")
            return EXIT_OK if not problems else 1
        return run_stage(args)
    except Refusal as err:
        print(f"REFUSED: {err}", file=sys.stderr)
        return EXIT_EVIDENCE if "redaction check" in str(err) else EXIT_REFUSED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
