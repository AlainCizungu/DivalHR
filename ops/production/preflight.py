#!/usr/bin/env python3
"""OPS-PROD-001: the read-only production preflight of the DivalHR controlled pilot.

Operator-run, from a checkout of the release being inspected, with the operator's own AWS CLI
credentials:

  preflight.py run --region us-east-1 --commit <approved 40-character sha>
                   [--ami-id ami-...] [--sender-domain example.com] [--instance-type m6i.large] [--out DIR]
  preflight.py verify DIR [--expect-commit SHA]
  preflight.py operations

It discovers and validates prerequisites ONLY. Every AWS call goes through one allow-list
(ALLOWED): only describe-, list- and get- operations that return metadata, never a secret, a
credential or a certificate body. It creates, changes and deletes nothing in AWS, DNS, ACM, SES,
GitHub or hr-dev, and it does not touch Terraform state (it never runs Terraform).

The run is bound to evidence: it refuses unless the checkout is clean (no uncommitted tracked change,
nothing untracked under the production paths) at the explicit approved commit, which must already be
on origin/main. The commit, tree and the tool's own checksum are written into the evidence.

Fail closed: a missing certificate, sending identity, candidate image, permission or quota is a
blocker, never a pass. Exit codes: 0 no blocker; 3 blockers found (the evidence is still written);
2 refused (usage, region, environment); 4 the redaction or evidence check failed (nothing written).

The evidence (report.json, report.md, SHA256SUMS) is redacted by construction: results carry only
fixed vocabulary and counts, and the finished text is scanned for account ids, ARNs, hosted-zone
ids, AMI ids, resource ids, e-mail addresses, DNS validation values and the exact values the run
saw, and refused if anything matches.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

NO_CHANGE = "NO AWS/DNS/ACM/SES RESOURCE WAS CHANGED"
SCHEMA = 1
REPO = Path(__file__).resolve().parents[2]
TF_DIR = REPO / "infrastructure/production/terraform"
DOMAINS = ("divalhr.com", "www.divalhr.com", "app.divalhr.com")
# Lower-case substrings that mark a production-prefixed resource (names, never identifiers).
PREFIX_MARKS = ("divalhr-prod", "divalhr/prod")
GOOD = frozenset({"PASS", "OK", "VERIFIED"})
STATUSES = frozenset(
    {
        "PASS", "OK", "VERIFIED", "ABSENT", "INCOMPLETE", "AMBIGUOUS", "MISSING", "PENDING",
        "SANDBOX", "DISABLED", "LOW", "UNKNOWN", "COLLISION", "FAIL", "INFO", "NOT_PROVEN", "NOT_RUN",
    }
)
EXIT_OK, EXIT_BLOCKED, EXIT_REFUSED, EXIT_EVIDENCE = 0, 3, 2, 4

# The complete list of AWS CLI operations this tool can ever call. Nothing else is reachable.
ALLOWED = frozenset(
    {
        ("sts", "get-caller-identity"),
        ("ec2", "describe-availability-zones"),
        ("ec2", "describe-instance-types"),
        ("ec2", "describe-instance-type-offerings"),
        ("ec2", "describe-vpc-endpoint-services"),
        ("ec2", "describe-images"),
        ("ec2", "describe-vpcs"),
        ("ec2", "describe-internet-gateways"),
        ("ec2", "describe-instances"),
        ("ec2", "describe-volumes"),
        ("ec2", "describe-vpc-endpoints"),
        ("route53", "list-hosted-zones-by-name"),
        ("route53", "list-health-checks"),
        ("route53", "list-tags-for-resources"),
        ("acm", "list-certificates"),
        ("acm", "describe-certificate"),
        ("sesv2", "get-account"),
        ("sesv2", "get-email-identity"),
        ("elbv2", "describe-load-balancers"),
        ("elbv2", "describe-target-groups"),
        ("wafv2", "list-web-acls"),
        ("wafv2", "list-ip-sets"),
        ("kms", "list-aliases"),
        ("s3api", "list-buckets"),
        ("ecr", "describe-repositories"),
        ("secretsmanager", "list-secrets"),
        ("ssm", "describe-parameters"),
        ("logs", "describe-log-groups"),
        ("cloudwatch", "describe-alarms"),
        ("sns", "list-topics"),
        ("dlm", "get-lifecycle-policies"),
        ("iam", "list-roles"),
        ("iam", "list-policies"),
        ("iam", "list-instance-profiles"),
        ("service-quotas", "list-service-quotas"),
    }
)
# Belt and braces on top of the allow-list: a verb of change can never be an operation name.
FORBIDDEN_VERB = re.compile(
    r"(^|-)(create|put|update|modify|delete|remove|request|send|apply|attach|detach|associate|"
    r"disassociate|register|deregister|run|start|stop|terminate|tag|untag|import|export|generate|"
    r"issue|enable|disable|set|revoke|authorize|reset|cancel|invoke|publish|upload|copy|restore|"
    r"rotate|replace|reboot|accept|reject|resend|verify)(-|$)"
)
FORBIDDEN_ARGS = frozenset(
    {"--with-decryption", "--region", "--endpoint-url", "--profile", "--cli-input-json",
     "--cli-input-yaml", "--generate-cli-skeleton"}
)
DENIED = re.compile(
    r"AccessDenied|UnauthorizedOperation|UnauthorizedAccess|not authorized|AuthFailure|OptInRequired",
    re.I,
)
NOT_FOUND = re.compile(r"NotFoundException|ResourceNotFound|NoSuchEntity|does not exist", re.I)

# Patterns that must never appear in anything written or printed.
SCRUB = {
    "account-id": re.compile(r"(?<![0-9A-Za-z])\d{12}(?![0-9A-Za-z])"),
    "arn": re.compile(r"arn:aws[a-z-]*:", re.I),
    "hosted-zone-id": re.compile(r"\bZ[0-9A-Z]{8,32}\b"),
    "ami-id": re.compile(r"\bami-[0-9a-f]{8,}\b"),
    "resource-id": re.compile(r"\b(vpce?|vol|i|sg|subnet|igw|rtb|snap|eipalloc)-[0-9a-f]{8,}\b"),
    "e-mail-address": re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+"),
    "dns-validation": re.compile(r"\b_[0-9a-f]{32}\.", re.I),
    "access-key": re.compile(r"\b(AKIA|ASIA)[0-9A-Z]{16}\b"),
}

BAKED_IMAGE = (
    "Docker Engine and the Compose plugin",
    "AWS CLI v2",
    "git",
    "Python 3",
    "curl",
    "OpenSSL",
    "Node.js 24.21 or newer within 24.x (the repository engine line, >=24.21.0 <25)",
    "SSM agent (Session Manager is the only access path)",
    "CloudWatch agent (also named by the ami_id variable in variables.tf)",
)


class Refusal(Exception):
    """The run must not start or continue (usage, region, environment)."""


# ---- the read-only AWS boundary -------------------------------------------------------------
def guard(service: str, operation: str, args: tuple[str, ...]) -> None:
    if not re.fullmatch(r"[a-z0-9-]+", service) or not re.fullmatch(r"[a-z0-9-]+", operation):
        raise Refusal("malformed AWS operation name")
    if (service, operation) not in ALLOWED:
        raise Refusal(f"{service} {operation} is not on the read-only allow-list")
    if not operation.startswith(("describe-", "list-", "get-")) or FORBIDDEN_VERB.search(operation):
        raise Refusal(f"{service} {operation} is not a read-only operation")
    for arg in args:
        if arg in FORBIDDEN_ARGS:
            raise Refusal(f"argument {arg} is not permitted")


class AwsReadOnly:
    def __init__(self, region: str) -> None:
        self.region = region
        self.stats: dict[str, dict[str, int]] = {}

    def call(self, service: str, operation: str, *args: str) -> tuple[str, dict]:
        guard(service, operation, args)
        cmd = ["aws", service, operation, "--region", self.region, "--output", "json", *args]
        env = dict(os.environ, AWS_PAGER="")
        status, data = "error", {}
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True, timeout=180, env=env, check=False
            )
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
            elif NOT_FOUND.search(proc.stderr):
                status = "notfound"
            # stderr is classified and dropped: it can carry identifiers and is never printed.
        row = self.stats.setdefault(f"{service} {operation}", {})
        row[status] = row.get(status, 0) + 1
        return status, data if status == "ok" else {}

    def operations(self) -> list[str]:
        return sorted(self.stats)


# ---- read-only DNS lookups (public resolvers, TXT only) -------------------------------------
def txt_records(name: str) -> str | None:
    """Lower-cased TXT text of `name`, or None when the lookup itself could not be made."""
    try:
        proc = subprocess.run(
            ["dig", "+short", "+time=5", "+tries=2", "TXT", name],
            capture_output=True, text=True, timeout=30, check=False,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    return proc.stdout.lower() if proc.returncode == 0 else None


# ---- what the merged Terraform asks for (static, never executed) ----------------------------
def tf_text(name: str) -> str:
    return (TF_DIR / name).read_text(encoding="utf-8")


def tf_interface_endpoints() -> list[str]:
    found = re.search(r"interface_endpoints\s*=\s*\[([^\]]*)\]", tf_text("network.tf"))
    return sorted(re.findall(r'"([^"]+)"', found.group(1))) if found else []


def tf_variable(name: str) -> str:
    found = re.search(rf'^variable "{name}" \{{[\s\S]*?^\}}', tf_text("variables.tf"), re.M)
    return found.group(0) if found else ""


def tf_number_default(name: str) -> int:
    found = re.search(r"default\s*=\s*(\d+)", tf_variable(name))
    return int(found.group(1)) if found else 0


def tf_services() -> list[str]:
    found = re.search(r"default\s*=\s*\[([^\]]*)\]", tf_variable("services"))
    return re.findall(r'"([^"]+)"', found.group(1)) if found else []


def tf_has_no_default(name: str) -> bool:
    block = tf_variable(name)
    return bool(block) and not re.search(r"^\s*default\s*=", block, re.M)


def tf_resource_types() -> set[str]:
    types: set[str] = set()
    for path in TF_DIR.glob("*.tf"):
        types.update(re.findall(r'^resource "([a-z0-9_]+)"', path.read_text(encoding="utf-8"), re.M))
    return types


# ---- results --------------------------------------------------------------------------------
def item(section: int, key: str, title: str, status: str, note: str = "", blocking: bool | None = None) -> dict:
    assert status in STATUSES, status
    return {
        "id": key,
        "section": section,
        "title": title,
        "status": status,
        "blocking": (status not in GOOD) if blocking is None else blocking,
        "note": note,
    }


def tag_names(tags: list | None) -> list[str]:
    return [t.get("Value", "") for t in (tags or []) if t.get("Key") == "Name"]


def marked(names: list[str]) -> list[str]:
    return [n for n in names if any(mark in n.lower() for mark in PREFIX_MARKS)]


def suffixes(region: str, zones: list[str]) -> str:
    return ",".join(z[len(region):] for z in zones) or "none"


class Context:
    """Facts shared between checks. Holds raw values; nothing here is ever written out."""

    def __init__(self, region: str, ami_id: str, sender_domain: str, instance_type: str) -> None:
        self.region, self.ami_id, self.sender_domain, self.instance_type = (
            region, ami_id, sender_domain, instance_type,
        )
        self.zones: list[str] = []
        self.offered: list[str] = []
        self.host_zone = ""
        self.second_zone = ""
        self.vcpus = 0
        self.archs: list[str] = []
        self.counts: dict[str, int] = {}
        self.api: dict[str, str] = {}  # api label -> ok | denied | error
        self.have_cert = False
        self.gp3_quota_found = False
        self.ses_account: dict = {}


# ---- section 1: identity and region ---------------------------------------------------------
def check_identity(aws: AwsReadOnly, ctx: Context, red: "Redactor") -> list[dict]:
    status, ident = aws.call("sts", "get-caller-identity")
    out: list[dict] = []
    account, arn = str(ident.get("Account", "")), str(ident.get("Arn", ""))
    if status == "ok" and re.fullmatch(r"\d{12}", account) and arn:
        red.learn(account, arn)
        out.append(item(1, "identity", "STS caller identity is valid", "PASS", "account id and ARN are never recorded"))
    else:
        out.append(item(1, "identity", "STS caller identity is valid", "FAIL", "the credentials are missing, expired or refused"))
        return out
    out.append(item(1, "region", "Effective AWS CLI region equals the explicit operator region", "PASS", f"{ctx.region}"))
    status, data = aws.call(
        "ec2", "describe-availability-zones",
        "--filters", "Name=state,Values=available", "Name=zone-type,Values=availability-zone",
    )
    zones = sorted(
        z["ZoneName"] for z in data.get("AvailabilityZones", []) if str(z.get("ZoneName", "")).startswith(ctx.region)
    )
    ctx.zones = zones
    if status == "denied":
        out.append(item(1, "zones", "At least two usable availability zones", "UNKNOWN", "describe permission denied"))
    elif len(zones) >= 2:
        out.append(item(1, "zones", "At least two usable availability zones", "PASS", f"{len(zones)} usable; suffixes {suffixes(ctx.region, zones)}"))
    else:
        out.append(item(1, "zones", "At least two usable availability zones", "FAIL", f"{len(zones)} usable"))
    return out


# ---- section 2: DNS zone and certificate ----------------------------------------------------
def covers(names: set[str]) -> bool:
    return all(domain in names for domain in DOMAINS)


def check_dns_and_certificate(aws: AwsReadOnly, ctx: Context, red: "Redactor") -> list[dict]:
    out: list[dict] = []
    status, data = aws.call("route53", "list-hosted-zones-by-name", "--dns-name", DOMAINS[0], "--max-items", "20")
    if status != "ok":
        out.append(item(2, "hosted_zone", "Public hosted zone for the commercial domain", "UNKNOWN", "the zone list could not be read"))
    else:
        zones = [
            z for z in data.get("HostedZones", [])
            if str(z.get("Name", "")).rstrip(".").lower() == DOMAINS[0] and not z.get("Config", {}).get("PrivateZone", False)
        ]
        for z in zones:
            red.learn(str(z.get("Id", "")), str(z.get("Id", "")).rsplit("/", 1)[-1])
        word = "ABSENT" if not zones else ("PASS" if len(zones) == 1 else "AMBIGUOUS")
        out.append(item(2, "hosted_zone", "Public hosted zone for the commercial domain", word, "PASS, ABSENT or AMBIGUOUS only; the id is never recorded"))

    status, listing = aws.call(
        "acm", "list-certificates", "--certificate-statuses", "ISSUED",
        "--includes", "keyTypes=RSA_2048,RSA_3072,RSA_4096,EC_prime256v1,EC_secp384r1,EC_secp521r1",
    )
    if status != "ok":
        out.append(item(2, "certificate", "ISSUED ACM certificate covering the three exact production names", "UNKNOWN", "the certificate list could not be read"))
    else:
        summaries = listing.get("CertificateSummaryList", [])
        full = partial = unreadable = 0
        for summary in summaries[:200]:
            arn = str(summary.get("CertificateArn", ""))
            red.learn(arn)
            st, detail = aws.call("acm", "describe-certificate", "--certificate-arn", arn)
            cert = detail.get("Certificate", {})
            if st != "ok" or cert.get("Status") != "ISSUED":
                unreadable += 1
                continue
            names = {str(cert.get("DomainName", "")).lower(), *[str(n).lower() for n in cert.get("SubjectAlternativeNames", [])]}
            if covers(names):
                full += 1
            elif any(d in names for d in DOMAINS) or any(n.startswith("*.") and d.endswith(n[1:]) for n in names for d in DOMAINS):
                partial += 1
        if full:
            word, note = "PASS", f"{full} issued certificate(s) list all three names exactly; the ARN is never recorded"
        elif partial:
            word, note = "INCOMPLETE", f"{partial} issued certificate(s) cover only some of the three exact names (a wildcard does not count)"
        elif unreadable:
            word, note = "UNKNOWN", "issued certificates exist but could not be read"
        else:
            word, note = "ABSENT", "no issued certificate for any of the names"
        ctx.have_cert = word == "PASS"
        out.append(item(2, "certificate", "ISSUED ACM certificate covering the three exact production names", word, note))
    out.append(
        item(
            2, "sequencing", "Sequencing rule: the issued certificate comes BEFORE provisioning", "INFO",
            "the HTTPS listener needs certificate_arn at terraform apply; request and DNS-validate the certificate first, as its own approved step",
            blocking=False,
        )
    )
    return out


# ---- section 3: SES --------------------------------------------------------------------------
def spf_alignment(ident: dict, domain: str, title: str) -> dict:
    """SPF alignment for mail sent through SES: a verified custom MAIL FROM subdomain of the sender
    domain whose own DNS has an SPF record naming Amazon SES. Without it SPF does not align with the
    From address and DMARC rests on DKIM alone."""
    attrs = ident.get("MailFromAttributes") or {}
    mail_from = str(attrs.get("MailFromDomain", "")).lower()
    state = str(attrs.get("MailFromDomainStatus", "")).upper()
    if not mail_from:
        return item(3, "spf_aligned", title, "ABSENT", "no custom MAIL FROM domain: SES uses its own, so SPF cannot align with the From domain and DMARC would rest on DKIM alone")
    if not mail_from.endswith("." + domain):
        return item(3, "spf_aligned", title, "FAIL", "the MAIL FROM domain is not a subdomain of the sender domain, so SPF would not align")
    if state != "SUCCESS":
        return item(3, "spf_aligned", title, "PENDING" if state in ("PENDING", "") else "FAIL", "the custom MAIL FROM domain is not verified by SES")
    text = txt_records(mail_from)
    if text is None:
        return item(3, "spf_aligned", title, "UNKNOWN", "the MAIL FROM SPF lookup could not be made")
    ok = "v=spf1" in text and "amazonses.com" in text
    return item(3, "spf_aligned", title, "PASS" if ok else "ABSENT", "a verified custom MAIL FROM domain" + (" with an SPF record naming Amazon SES" if ok else " but no SPF record naming Amazon SES"))


def check_ses(aws: AwsReadOnly, ctx: Context, services: dict) -> list[dict]:
    out: list[dict] = []
    smtp = f"com.amazonaws.{ctx.region}.email-smtp"
    out.append(
        item(3, "ses_endpoint_service", "SES SMTP VPC endpoint service is available", "PASS" if smtp in services["interface"] else "ABSENT", "email-smtp (Interface)")
    )
    status, account = aws.call("sesv2", "get-account")
    ctx.ses_account = account
    if status != "ok":
        for key, title in (("ses_production_access", "SES production access (out of the sandbox)"), ("ses_sending", "SES sending enabled")):
            out.append(item(3, key, title, "UNKNOWN", "the SES account could not be read"))
    else:
        out.append(item(3, "ses_production_access", "SES production access (out of the sandbox)", "PASS" if account.get("ProductionAccessEnabled") else "SANDBOX", "out of the sandbox" if account.get("ProductionAccessEnabled") else "sandbox limits recipients and volume; production access is a separate request"))
        out.append(item(3, "ses_sending", "SES sending enabled", "PASS" if account.get("SendingEnabled") else "DISABLED", f"enforcement {account.get('EnforcementStatus', 'unknown')}"))

    domain = ctx.sender_domain
    spf_title = "SPF aligned for SES mail (custom MAIL FROM subdomain with its own SPF record)"
    if not domain:
        for key, title in (("ses_identity", "SES sending identity for the approved sender domain"), ("ses_dkim", "DKIM"), ("spf_aligned", spf_title), ("dmarc", "DMARC")):
            out.append(item(3, key, title, "MISSING", "no sender domain was supplied (--sender-domain)"))
    else:
        status, ident = aws.call("sesv2", "get-email-identity", "--email-identity", domain)
        if status == "notfound":
            for key, title, word in (("ses_identity", "SES sending identity for the approved sender domain", "ABSENT"), ("ses_dkim", "DKIM", "ABSENT"), ("spf_aligned", spf_title, "ABSENT")):
                out.append(item(3, key, title, word, "no sending identity exists for the domain"))
        elif status != "ok":
            for key, title in (("ses_identity", "SES sending identity for the approved sender domain"), ("ses_dkim", "DKIM"), ("spf_aligned", spf_title)):
                out.append(item(3, key, title, "UNKNOWN", "the identity could not be read"))
        else:
            out.append(item(3, "ses_identity", "SES sending identity for the approved sender domain", "VERIFIED" if ident.get("VerifiedForSendingStatus") else "PENDING", "VERIFIED, PENDING or ABSENT only"))
            dkim = str(ident.get("DkimAttributes", {}).get("Status", "")).upper()
            word = "PASS" if dkim == "SUCCESS" else ("PENDING" if dkim in ("PENDING", "NOT_STARTED", "") else "FAIL")
            out.append(item(3, "ses_dkim", "DKIM", word, "tokens are never read or recorded; an aligned DKIM signature is what lets DMARC pass"))
            out.append(spf_alignment(ident, domain, spf_title))
        # An SPF record on the sender domain itself is NOT readiness: SES sends from its own MAIL FROM
        # domain unless a custom one is verified, so an apex record does not align with the From address.
        apex = txt_records(domain)
        out.append(
            item(3, "spf_domain_record", "SPF record on the sender domain itself (informational)",
                 "UNKNOWN" if apex is None else ("PASS" if "v=spf1" in apex else "ABSENT"),
                 "present or absent only; it does not make SES mail SPF-aligned, which needs the custom MAIL FROM line above",
                 blocking=False)
        )
        dmarc = txt_records(f"_dmarc.{domain}")
        out.append(item(3, "dmarc", "DMARC record on the sender domain", "UNKNOWN" if dmarc is None else ("PASS" if "v=dmarc1" in dmarc else "ABSENT"), "a TXT lookup on a public resolver; the record is never recorded"))
    out.append(item(3, "smtp_credentials", "SMTP credentials", "INFO", "none were created or read; credential creation is a separately approved step", blocking=False))
    return out


# ---- section 4: infrastructure and service availability ------------------------------------
def check_services(aws: AwsReadOnly, ctx: Context) -> tuple[list[dict], dict]:
    out: list[dict] = []
    endpoints = tf_interface_endpoints()
    status, data = aws.call("ec2", "describe-vpc-endpoint-services")
    detail: dict[str, list[dict]] = {}
    for entry in data.get("ServiceDetails", []):
        detail.setdefault(str(entry.get("ServiceName", "")), []).append(entry)
    interface = {
        name: [e for e in entries if any(t.get("ServiceType") == "Interface" for t in e.get("ServiceType", []))]
        for name, entries in detail.items()
    }
    interface = {name: entries for name, entries in interface.items() if entries}
    gateway = {
        name for name, entries in detail.items()
        if any(t.get("ServiceType") == "Gateway" for e in entries for t in e.get("ServiceType", []))
    }
    services = {"interface": set(interface), "gateway": gateway}
    core = [f"com.amazonaws.{ctx.region}.{n}" for n in endpoints if n != "email-smtp"]
    everything = [f"com.amazonaws.{ctx.region}.{n}" for n in endpoints]
    if status != "ok":
        word, note = "UNKNOWN", "the endpoint service list could not be read"
    else:
        missing = [n for n in core if n not in interface]
        word = "PASS" if not missing else "INCOMPLETE"
        note = f"{len(core) - len(missing)} of {len(core)} platform interface endpoint services exist"
    out.append(item(4, "endpoint_services", "Interface endpoint services of the platform (all but SES)", word, note))
    s3 = f"com.amazonaws.{ctx.region}.s3"
    out.append(item(4, "endpoint_s3_gateway", "S3 gateway endpoint service", ("UNKNOWN" if status != "ok" else ("PASS" if s3 in gateway else "ABSENT")), "Gateway"))

    stat_t, types = aws.call("ec2", "describe-instance-types", "--instance-types", ctx.instance_type)
    info = (types.get("InstanceTypes") or [{}])[0]
    ctx.vcpus = int(info.get("VCpuInfo", {}).get("DefaultVCpus", 0))
    ctx.archs = list(info.get("ProcessorInfo", {}).get("SupportedArchitectures", []))
    stat_o, offerings = aws.call(
        "ec2", "describe-instance-type-offerings", "--location-type", "availability-zone",
        "--filters", f"Name=instance-type,Values={ctx.instance_type}",
    )
    offered = {str(o.get("Location", "")) for o in offerings.get("InstanceTypeOfferings", [])}
    ctx.offered = [z for z in ctx.zones if z in offered]
    if stat_o != "ok" or not ctx.zones:
        word, note = "UNKNOWN", "the offerings could not be read"
    elif len(ctx.offered) >= 2:
        word, note = "PASS", f"offered in {len(ctx.offered)} candidate zones (suffixes {suffixes(ctx.region, ctx.offered)})"
    elif ctx.offered:
        word, note = "INCOMPLETE", "offered in only one candidate zone"
    else:
        word, note = "ABSENT", "offered in no candidate zone"
    out.append(item(4, "instance_offering", "Selected EC2 instance type is offered in at least two candidate zones", word, note))

    def has_all(zone: str) -> bool:
        return status == "ok" and all(
            any(zone in e.get("AvailabilityZones", []) for e in interface.get(n, [])) for n in everything
        )

    hosts = [z for z in ctx.offered if has_all(z)]
    if hosts:
        ctx.host_zone = hosts[0]
        ctx.second_zone = next((z for z in ctx.offered if z != ctx.host_zone), "")
    out.append(
        item(
            4, "host_zone", "A host zone where the instance type and every interface endpoint service (SES included) are available",
            "PASS" if hosts else ("UNKNOWN" if status != "ok" else "FAIL"),
            f"candidate host zone suffix {suffixes(ctx.region, hosts[:1])}; second zone suffix {suffixes(ctx.region, [ctx.second_zone] if ctx.second_zone else [])}" if hosts else "no offered zone has every interface endpoint service",
        )
    )
    return out, services


FAMILIES = (
    # key, label, api, service, operation, args, names(data)
    ("vpc", "VPC", "ec2", "ec2", "describe-vpcs", (), lambda d: [n for v in d.get("Vpcs", []) for n in tag_names(v.get("Tags"))]),
    ("instance", "EC2 instance", "ec2", "ec2", "describe-instances", ("--filters", "Name=tag:Name,Values=divalhr-prod*"), lambda d: [n for r in d.get("Reservations", []) for i in r.get("Instances", []) if i.get("State", {}).get("Name") != "terminated" for n in tag_names(i.get("Tags"))]),
    ("volume", "EBS volume", "ebs", "ec2", "describe-volumes", ("--filters", "Name=tag:Name,Values=divalhr-prod*"), lambda d: [n for v in d.get("Volumes", []) for n in tag_names(v.get("Tags"))]),
    ("vpc_endpoint", "VPC endpoint", "ec2", "ec2", "describe-vpc-endpoints", ("--filters", "Name=tag:Name,Values=divalhr-prod*"), lambda d: [n for v in d.get("VpcEndpoints", []) for n in tag_names(v.get("Tags"))]),
    ("igw", "Internet gateway", "ec2", "ec2", "describe-internet-gateways", (), lambda d: [n for g in d.get("InternetGateways", []) for n in tag_names(g.get("Tags"))]),
    ("alb", "load balancer", "alb", "elbv2", "describe-load-balancers", (), lambda d: [str(x.get("LoadBalancerName", "")) for x in d.get("LoadBalancers", [])]),
    ("target_group", "target group", "alb", "elbv2", "describe-target-groups", (), lambda d: [str(x.get("TargetGroupName", "")) for x in d.get("TargetGroups", [])]),
    ("web_acl", "WAF web ACL", "wafv2", "wafv2", "list-web-acls", ("--scope", "REGIONAL"), lambda d: [str(x.get("Name", "")) for x in d.get("WebACLs", [])]),
    ("ip_set", "WAF IP set", "wafv2", "wafv2", "list-ip-sets", ("--scope", "REGIONAL"), lambda d: [str(x.get("Name", "")) for x in d.get("IPSets", [])]),
    ("kms_alias", "KMS alias", "kms", "kms", "list-aliases", (), lambda d: [str(x.get("AliasName", "")) for x in d.get("Aliases", [])]),
    ("bucket", "S3 bucket", "s3", "s3api", "list-buckets", (), lambda d: [str(x.get("Name", "")) for x in d.get("Buckets", [])]),
    ("repository", "ECR repository", "ecr", "ecr", "describe-repositories", (), lambda d: [str(x.get("repositoryName", "")) for x in d.get("repositories", [])]),
    ("secret", "Secrets Manager secret", "secrets", "secretsmanager", "list-secrets", (), lambda d: [str(x.get("Name", "")) for x in d.get("SecretList", [])]),
    ("parameter", "SSM parameter", "ssm", "ssm", "describe-parameters", ("--parameter-filters", "Key=Name,Option=BeginsWith,Values=/divalhr/production"), lambda d: [str(x.get("Name", "")) for x in d.get("Parameters", [])]),
    ("log_group", "CloudWatch log group", "cloudwatch", "logs", "describe-log-groups", (), lambda d: [str(x.get("logGroupName", "")) for x in d.get("logGroups", [])]),
    ("alarm", "CloudWatch alarm", "cloudwatch", "cloudwatch", "describe-alarms", ("--alarm-name-prefix", "divalhr-prod"), lambda d: [str(x.get("AlarmName", "")) for x in d.get("MetricAlarms", [])]),
    ("topic", "SNS topic", "sns", "sns", "list-topics", (), lambda d: [str(x.get("TopicArn", "")).rsplit(":", 1)[-1] for x in d.get("Topics", [])]),
    ("dlm_policy", "DLM lifecycle policy", "dlm", "dlm", "get-lifecycle-policies", (), lambda d: [str(x.get("Description", "")) for x in d.get("Policies", [])]),
    ("iam_role", "IAM role", "iam", "iam", "list-roles", (), lambda d: [str(x.get("RoleName", "")) for x in d.get("Roles", [])]),
    ("iam_policy", "IAM policy", "iam", "iam", "list-policies", ("--scope", "Local"), lambda d: [str(x.get("PolicyName", "")) for x in d.get("Policies", [])]),
    ("iam_profile", "IAM instance profile", "iam", "iam", "list-instance-profiles", (), lambda d: [str(x.get("InstanceProfileName", "")) for x in d.get("InstanceProfiles", [])]),
)
REQUIRED_APIS = (
    ("alb", "Application Load Balancer API"),
    ("wafv2", "WAFv2 API"),
    ("kms", "KMS API"),
    ("s3", "S3 API (Object Lock itself can only be proven when the bucket is created)"),
    ("ecr", "ECR API"),
    ("secrets", "Secrets Manager API"),
    ("ssm", "SSM API"),
    ("cloudwatch", "CloudWatch and CloudWatch Logs APIs"),
    ("sns", "SNS API"),
    ("route53hc", "Route 53 health check API"),
    ("dlm", "Data Lifecycle Manager API"),
)


def note_api(state: dict, api: str, status: str) -> None:
    """Keeps the worst outcome per API: denied beats error beats ok."""
    new = "ok" if status == "ok" else ("denied" if status == "denied" else "error")
    rank = {"ok": 0, "error": 1, "denied": 2}
    if rank[new] >= rank.get(state.get(api, "ok"), 0):
        state[api] = new


def check_inventory(aws: AwsReadOnly, ctx: Context) -> list[dict]:
    out: list[dict] = []
    colliding: list[str] = []
    unreadable: list[str] = []
    api_state: dict[str, str] = {}
    raw: dict[str, dict] = {}
    for key, label, api, service, operation, args, names in FAMILIES:
        status, data = aws.call(service, operation, *args)
        raw[key] = data
        note_api(api_state, api, status)
        if status != "ok":
            unreadable.append(label)
            continue
        if marked(names(data)):
            colliding.append(label)
    # Route 53 health checks: names live in tags.
    status, checks = aws.call("route53", "list-health-checks")
    note_api(api_state, "route53hc", status)
    if status == "ok":
        ids = [str(c.get("Id", "")) for c in checks.get("HealthChecks", [])]
        hit = False
        for start in range(0, len(ids), 10):
            st, tags = aws.call("route53", "list-tags-for-resources", "--resource-type", "healthcheck", "--resource-ids", *ids[start:start + 10])
            if st != "ok":
                unreadable.append("Route 53 health check")
                break
            hit = hit or bool(marked([n for s in tags.get("ResourceTagSets", []) for n in tag_names(s.get("Tags"))]))
        if hit:
            colliding.append("Route 53 health check")
    else:
        unreadable.append("Route 53 health check")

    ctx.counts = {
        "vpcs": len(raw.get("vpc", {}).get("Vpcs", [])),
        "igws": len(raw.get("igw", {}).get("InternetGateways", [])),
        "albs": len([x for x in raw.get("alb", {}).get("LoadBalancers", []) if x.get("Type", "application") == "application"]),
        "web_acls": len(raw.get("web_acl", {}).get("WebACLs", [])),
        "repositories": len(raw.get("repository", {}).get("repositories", [])),
    }
    ctx.api = api_state
    for api, title in REQUIRED_APIS:
        state = api_state.get(api, "error")
        out.append(item(4, f"api_{api}", f"API reachable: {title}", "PASS" if state == "ok" else ("UNKNOWN" if state == "denied" else "FAIL"), "read call succeeded" if state == "ok" else ("permission denied" if state == "denied" else "the call failed")))
    if colliding:
        word, note = "COLLISION", f"production-prefixed resources already exist in {len(colliding)} families: {', '.join(sorted(colliding))} (names are not inspected further)"
    elif unreadable:
        word, note = "UNKNOWN", f"no collision seen, but {len(unreadable)} families could not be read: {', '.join(sorted(unreadable))}"
    else:
        word, note = "PASS", f"no divalhr-prod resource in {len(FAMILIES) + 1} resource families"
    out.append(item(4, "collisions", "No existing production-prefixed resource collides with the Terraform", word, note))
    return out


# ---- section 5: AMI --------------------------------------------------------------------------
def check_ami(aws: AwsReadOnly, ctx: Context, red: "Redactor") -> list[dict]:
    out: list[dict] = []
    if not ctx.ami_id:
        out.append(item(5, "ami", "Operator-supplied candidate AMI", "MISSING", "no candidate was supplied (--ami-id); the preflight never chooses a public image"))
    else:
        red.learn(ctx.ami_id)
        status, data = aws.call("ec2", "describe-images", "--image-ids", ctx.ami_id)
        image = (data.get("Images") or [{}])[0]
        if status == "notfound" or (status == "ok" and not image):
            out.append(item(5, "ami", "Operator-supplied candidate AMI", "ABSENT", "the image is not visible to this account in this region"))
        elif status != "ok":
            out.append(item(5, "ami", "Operator-supplied candidate AMI", "UNKNOWN", "the image could not be read"))
        else:
            root = next((m for m in image.get("BlockDeviceMappings", []) if m.get("DeviceName") == image.get("RootDeviceName")), {})
            checks = [
                ("available", "state is available", image.get("State") == "available"),
                ("architecture", f"architecture matches the instance type ({ctx.instance_type})", bool(ctx.archs) and image.get("Architecture") in ctx.archs),
                ("ebs_backed", "EBS-backed root device", image.get("RootDeviceType") == "ebs"),
                ("encryptable_root", "root volume has a snapshot, so an encrypted root can be created at launch", bool(root.get("Ebs", {}).get("SnapshotId"))),
                ("ena", "ENA support (required by the instance family)", bool(image.get("EnaSupport"))),
                ("not_deprecated", "image is not deprecated", not image.get("DeprecationTime") or str(image.get("DeprecationTime")) > datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")),
            ]
            for key, title, ok in checks:
                out.append(item(5, f"ami_{key}", f"AMI: {title}", "PASS" if ok else "FAIL", "from image metadata"))
            family = bool(re.search(r"amzn2|al2023|amazon-linux|ubuntu", str(image.get("Name", "")), re.I)) or image.get("ImageOwnerAlias") == "amazon"
            out.append(item(5, "ami_ssm_base", "AMI: base family ships the SSM agent (metadata hint only)", "INFO", "recognised base family" if family else "base family not recognised; the SSM agent is proven on the launched host", blocking=False))
    out.append(item(5, "ami_tools", "Baked-image tools (Docker and Compose, AWS CLI v2, git, Python 3, curl, OpenSSL, Node 24.21+, SSM agent)", "NOT_PROVEN", "image metadata cannot show installed tools; they are proven on the launched host (docs/OPS-PRODUCTION-PREFLIGHT.md section 5)", blocking=False))
    return out


# ---- section 6: quotas ----------------------------------------------------------------------
def quota_value(aws: AwsReadOnly, code: str, pattern: str) -> tuple[str, float | None]:
    status, data = aws.call("service-quotas", "list-service-quotas", "--service-code", code)
    if status != "ok":
        return "unknown", None
    for quota in data.get("Quotas", []):
        if re.search(pattern, str(quota.get("QuotaName", "")), re.I):
            return "found", float(quota.get("Value", 0))
    return "missing", None


def check_quotas(aws: AwsReadOnly, ctx: Context) -> list[dict]:
    out: list[dict] = []
    storage_tib = (tf_number_default("root_volume_gb") + tf_number_default("data_volume_gb")) / 1024
    repos_needed = ctx.counts.get("repositories", 0) + len(tf_services()) + 1
    wanted = (
        ("quota_ec2_vcpus", "EC2 On-Demand Standard vCPUs", "ec2", r"^Running On-Demand Standard", float(ctx.vcpus)),
        ("quota_vpcs", "VPCs per region", "vpc", r"^VPCs per Region$", ctx.counts.get("vpcs", 0) + 1.0),
        ("quota_endpoints", "Interface VPC endpoints per VPC", "vpc", r"^Interface VPC endpoints per VPC$", float(len(tf_interface_endpoints()))),
        ("quota_igw", "Internet gateways per region", "vpc", r"^Internet gateways per Region$", ctx.counts.get("igws", 0) + 1.0),
        ("quota_alb", "Application Load Balancers per region", "elasticloadbalancing", r"^Application Load Balancers per Region$", ctx.counts.get("albs", 0) + 1.0),
        ("quota_ebs_gp3", "EBS gp3 storage (TiB)", "ebs", r"General Purpose SSD \(gp3\) volumes, in TiB", storage_tib),
        ("quota_waf", "WAF web ACLs per region", "wafv2", r"web acls?.*(region)|(region).*web acls?", ctx.counts.get("web_acls", 0) + 1.0),
        ("quota_ecr", "ECR repositories per region", "ecr", r"repositories", float(repos_needed)),
    )
    for check_id, title, code, pattern, need in wanted:
        kind, value = quota_value(aws, code, pattern)
        if check_id == "quota_ebs_gp3":
            ctx.gp3_quota_found = kind == "found"
        if kind != "found" or value is None or (check_id == "quota_ec2_vcpus" and ctx.vcpus == 0):
            out.append(item(6, check_id, title, "UNKNOWN", "the quota could not be read"))
        else:
            out.append(item(6, check_id, title, "OK" if value >= need else "LOW", f"needs {need:g}, limit {value:g} (usage by other workloads is only counted where the inventory read it)"))
    types = tf_resource_types()
    none_needed = not ({"aws_eip", "aws_nat_gateway"} & types)
    out.append(item(6, "quota_eip_nat", "Elastic IPs and NAT gateways (expected none)", "OK" if none_needed else "FAIL", "the Terraform creates none" if none_needed else "the Terraform now creates one: this design expects none"))
    account = ctx.ses_account
    floor = int(os.environ.get("PREFLIGHT_SES_MIN_DAILY", "1000"))
    sent = float(account.get("SendQuota", {}).get("Max24HourSend", 0)) if account else 0.0
    if not account:
        out.append(item(6, "quota_ses", "SES daily sending quota", "UNKNOWN", "the SES account could not be read"))
    else:
        ok = bool(account.get("ProductionAccessEnabled")) and sent >= floor
        out.append(item(6, "quota_ses", "SES daily sending quota", "OK" if ok else "LOW", f"planning floor {floor}/day; the account limit is {sent:g}/day"))
    gp3 = "PASS" if ctx.api.get("ebs") == "ok" and ctx.gp3_quota_found else ("UNKNOWN" if ctx.api.get("ebs") == "denied" or ctx.api.get("ebs") == "ok" else "FAIL")
    out.append(item(4, "api_ebs_gp3", "EBS API reachable and gp3 offered (gp3 quota exists)", gp3, "judged by the gp3 quota entry; a volume is never created"))
    return out


# ---- section 7: Terraform inputs ------------------------------------------------------------
def check_terraform_inputs(ctx: Context, results: list[dict]) -> list[dict]:
    out: list[dict] = []
    needed = ("region", "availability_zones", "ami_id", "certificate_arn")
    out.append(item(7, "tf_required_inputs", "Terraform has no default for region, availability zones, AMI or certificate", "PASS" if all(tf_has_no_default(n) for n in needed) else "FAIL", "static read of variables.tf"))
    manage = re.search(r"default\s*=\s*false", tf_variable("manage_dns"))
    out.append(item(7, "tf_manage_dns", "manage_dns defaults to false (DNS is changed by hand under a separate approval)", "PASS" if manage else "FAIL", "static read of variables.tf"))
    example = TF_DIR / "operator.tfvars.example"
    text = example.read_text(encoding="utf-8") if example.exists() else ""
    clean = bool(text) and not any(p.search(text) for n, p in SCRUB.items() if n != "e-mail-address")
    out.append(item(7, "tf_template", "Operator template exists with placeholders only", "PASS" if clean else "FAIL", "operator.tfvars.example; real values live in an untracked terraform.tfvars"))
    by_id = {r["id"]: r for r in results}
    missing = []
    if by_id.get("zones", {}).get("status") != "PASS" or not ctx.host_zone:
        missing.append("availability_zones")
    if not ctx.ami_id or any(by_id.get(k, {}).get("status") != "PASS" for k in ("ami_available", "ami_architecture", "ami_ebs_backed")):
        missing.append("ami_id")
    if by_id.get("certificate", {}).get("status") != "PASS":
        missing.append("certificate_arn")
    out.append(item(7, "tf_inputs_ready", "Every required Terraform input can be filled from verified values", "PASS" if not missing else "MISSING", "all inputs verified" if not missing else f"not yet available: {', '.join(missing)}"))
    out.append(item(7, "tf_plan", "init, validate and a refresh-disabled plan", "NOT_RUN", "init and validate run in CI; the plan is a separate, explicitly gated command (ops/production/plan-readiness.sh) and never part of this preflight", blocking=False))
    return out


# ---- redaction and evidence ------------------------------------------------------------------
class Redactor:
    def __init__(self) -> None:
        self.literals: set[str] = set()

    def learn(self, *values: str) -> None:
        self.literals.update(v for v in values if v and len(v) >= 6)

    def violations(self, text: str) -> list[str]:
        found = [name for name, pattern in SCRUB.items() if pattern.search(text)]
        if any(lit in text for lit in self.literals):
            found.append("value seen during the run")
        return found


def render_markdown(doc: dict) -> str:
    lines = [
        "# OPS-PROD-001: read-only production preflight",
        "",
        f"- Approved release commit inspected: `{doc['commit']}` (tree `{doc['tree']}`, clean checkout, on origin/main)",
        f"- Tool checksum (preflight.py sha256): `{doc['tool_sha256']}`",
        f"- Region: `{doc['region']}`",
        f"- Timestamp (UTC): `{doc['timestamp']}`",
        f"- Verdict: **{doc['verdict']}**",
        "",
        f"**{NO_CHANGE}**",
        "",
        "## Results",
        "",
        "| Section | Check | Result | Note |",
        "| --- | --- | --- | --- |",
    ]
    for r in doc["results"]:
        mark = " (blocks provisioning)" if r["blocking"] else ""
        lines.append(f"| {r['section']} | {r['title']} | {r['status']}{mark} | {r['note']} |")
    lines += ["", "## Prerequisites blocking provisioning", ""]
    lines += [f"- {r['title']}: {r['status']}" for r in doc["results"] if r["blocking"]] or ["- none"]
    lines += ["", "## Baked-image requirements (proven on the launched host, not here)", ""]
    lines += [f"- [ ] {entry}" for entry in BAKED_IMAGE]
    lines += ["", "## AWS operations invoked (read-only)", ""]
    lines += [f"- `{name}` ({row})" for name, row in doc["operations"].items()]
    lines += ["", "Public DNS lookups: TXT queries through `dig` for the sender domain's SPF and DMARC.", "", NO_CHANGE, ""]
    return "\n".join(lines)


def git_value(*args: str) -> str:
    try:
        return subprocess.run(["git", "-C", str(REPO), *args], capture_output=True, text=True, timeout=30, check=False).stdout.strip()
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return ""


def write_evidence(doc: dict, red: Redactor, out_dir: Path) -> None:
    body_json = json.dumps(doc, indent=2, sort_keys=True) + "\n"
    body_md = render_markdown(doc)
    for text in (body_json, body_md):
        bad = red.violations(text)
        if bad:
            raise Refusal("the evidence failed the redaction check (" + ", ".join(sorted(set(bad))) + "); nothing was written")
    out_dir.mkdir(parents=True, exist_ok=False)
    sums = []
    for name, text in (("report.json", body_json), ("report.md", body_md)):
        (out_dir / name).write_text(text, encoding="utf-8")
        sums.append(f"{hashlib.sha256(text.encode('utf-8')).hexdigest()}  {name}")
    (out_dir / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="utf-8")
    for name in ("report.json", "report.md", "SHA256SUMS"):
        (out_dir / name).chmod(stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)


def verify_evidence(directory: Path, expect_commit: str | None = None) -> list[str]:
    problems: list[str] = []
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
    text_json, text_md = (directory / "report.json").read_text(encoding="utf-8"), (directory / "report.md").read_text(encoding="utf-8")
    for name, text in (("report.json", text_json), ("report.md", text_md)):
        if NO_CHANGE not in text:
            problems.append(f"{name}: the no-change statement is missing")
        for found in Redactor().violations(text):
            problems.append(f"{name}: redaction pattern {found}")
    try:
        doc = json.loads(text_json)
        bad = [r for r in doc["results"] if r["status"] not in STATUSES]
        blockers = [r["id"] for r in doc["results"] if r["blocking"]]
        if doc.get("schema") != SCHEMA or bad:
            problems.append("report.json: unknown schema or status")
        if (doc["verdict"] == "READY FOR PROVISIONING REVIEW") != (not blockers):
            problems.append("report.json: the verdict does not match the blockers")
        if doc.get("statement") != NO_CHANGE:
            problems.append("report.json: the no-change statement differs")
        if not SHA40.fullmatch(str(doc.get("commit", ""))) or not SHA40.fullmatch(str(doc.get("tree", ""))):
            problems.append("report.json: the evidence is not bound to a full commit and tree")
        if doc.get("checkout") != "clean":
            problems.append("report.json: the evidence was not produced from a clean checkout")
        if not re.fullmatch(r"[0-9a-f]{64}", str(doc.get("tool_sha256", ""))):
            problems.append("report.json: the tool checksum is missing")
        if expect_commit and doc.get("commit") != expect_commit:
            problems.append("report.json: the evidence was produced at a different commit than expected")
    except (KeyError, ValueError):
        problems.append("report.json: not a valid report")
    return problems


# ---- the run -----------------------------------------------------------------------------------
def effective_region() -> str:
    for name in ("AWS_REGION", "AWS_DEFAULT_REGION"):
        if os.environ.get(name):
            return os.environ[name]
    try:
        proc = subprocess.run(["aws", "configure", "get", "region"], capture_output=True, text=True, timeout=30, check=False)
    except FileNotFoundError as err:
        raise Refusal("the AWS CLI (aws) is not installed") from err
    return proc.stdout.strip()


SHA40 = re.compile(r"[0-9a-f]{40}")
DOMAIN = re.compile(r"(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}")
AMI_ID = re.compile(r"ami-[0-9a-f]{8,17}")
# Paths whose content the evidence vouches for: nothing untracked or modified may sit under them.
BOUND_PATHS = ("infrastructure/production", "ops/production", "docs/OPS-PRODUCTION-PREFLIGHT.md")


def clean_sender_domain(value: str, source: str) -> str:
    """The sender domain is operator input from a flag or the environment: lower-case domain names only."""
    if value and (not DOMAIN.fullmatch(value) or "hr-dev" in value or value.startswith("localhost")):
        raise Refusal(f"{source} must be a plain lower-case production domain name (never an e-mail address, a test host or a value with spaces or newlines)")
    return value


def clean_ami_id(value: str, source: str) -> str:
    if value and not AMI_ID.fullmatch(value):
        raise Refusal(f"{source} is not an AMI id")
    return value


def checkout_binding(commit: str) -> dict:
    """Evidence is only produced from a clean checkout at the explicit approved commit, which must
    already be on origin/main. Anything else is refused before a single AWS call."""
    if not SHA40.fullmatch(commit or ""):
        raise Refusal("--commit is required: the full 40-character approved commit")
    if git_value("rev-parse", "HEAD") != commit:
        raise Refusal("the checkout is not at the approved commit")
    if git_value("status", "--porcelain", "--untracked-files=no"):
        raise Refusal("tracked files have uncommitted changes; use a clean checkout")
    if git_value("status", "--porcelain", "--untracked-files=all", "--", *BOUND_PATHS):
        raise Refusal("untracked or modified files exist under the production paths; use a clean checkout")
    try:
        contained = subprocess.run(
            ["git", "-C", str(REPO), "merge-base", "--is-ancestor", commit, "origin/main"],
            capture_output=True, timeout=30, check=False,
        ).returncode == 0
    except (FileNotFoundError, subprocess.TimeoutExpired):
        contained = False
    if not contained:
        raise Refusal("the approved commit is not on origin/main (git fetch, and approve a merged commit)")
    tool = hashlib.sha256((REPO / "ops/production/preflight.py").read_bytes()).hexdigest()
    return {"commit": commit, "tree": git_value("rev-parse", "HEAD^{tree}"), "tool_sha256": tool}


def validate_inputs(args: argparse.Namespace) -> dict:
    if not re.fullmatch(r"[a-z]{2}(-[a-z]+)+-\d", args.region or ""):
        raise Refusal("--region is required (an explicit AWS region such as us-east-1)")
    if any(name.startswith("AWS_ENDPOINT_URL") for name in os.environ):
        raise Refusal("an AWS endpoint override is set; the preflight only talks to the real AWS endpoints")
    # Flags and environment are validated by the same rules, after the environment is resolved.
    args.ami_id = clean_ami_id(args.ami_id or os.environ.get("PREFLIGHT_AMI_ID", ""), "the AMI id")
    args.sender_domain = clean_sender_domain(
        args.sender_domain or os.environ.get("PREFLIGHT_SENDER_DOMAIN", ""), "the sender domain"
    )
    if not re.fullmatch(r"[a-z0-9]+\.[a-z0-9]+", args.instance_type):
        raise Refusal("--instance-type is not an instance type")
    binding = checkout_binding(args.commit)
    configured = effective_region()
    if configured != args.region:
        raise Refusal("the effective AWS CLI region differs from --region; nothing was called")
    return binding


def run(args: argparse.Namespace) -> int:
    binding = validate_inputs(args)
    ami, domain = args.ami_id, args.sender_domain
    ctx = Context(args.region, ami, domain, args.instance_type)
    red = Redactor()
    aws = AwsReadOnly(args.region)
    results = check_identity(aws, ctx, red)
    if results[0]["status"] == "PASS":
        results += check_dns_and_certificate(aws, ctx, red)
        services_items, services = check_services(aws, ctx)
        results += check_ses(aws, ctx, services)
        results += services_items
        results += check_inventory(aws, ctx)
        results += check_ami(aws, ctx, red)
        results += check_quotas(aws, ctx)
        results += check_terraform_inputs(ctx, results)
        denied = sorted(name for name, row in aws.stats.items() if row.get("denied"))
        errors = sorted(name for name, row in aws.stats.items() if row.get("error"))
        results.insert(
            3,
            item(1, "permissions", "The operator can perform every read, list and describe call used", "PASS" if not denied and not errors else "FAIL",
                 "no call was denied" if not denied and not errors else f"denied: {', '.join(denied) or 'none'}; failed: {', '.join(errors) or 'none'}"),
        )
    blockers = [r["id"] for r in results if r["blocking"]]
    now = datetime.datetime.now(datetime.timezone.utc)
    doc = {
        "schema": SCHEMA,
        "tool": "ops/production/preflight.py",
        "commit": binding["commit"],
        "tree": binding["tree"],
        "tool_sha256": binding["tool_sha256"],
        "checkout": "clean",
        "region": args.region,
        "timestamp": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "inputs": {"candidate_ami_supplied": bool(ami), "sender_domain_supplied": bool(domain)},
        "verdict": "READY FOR PROVISIONING REVIEW" if not blockers else f"BLOCKED ({len(blockers)} blocking)",
        "results": results,
        "blockers": blockers,
        "operations": {name: ", ".join(f"{k} {v}" for k, v in sorted(row.items())) for name, row in sorted(aws.stats.items())},
        "statement": NO_CHANGE,
    }
    out_dir = Path(args.out) if args.out else Path.cwd() / "preflight-evidence" / f"{now.strftime('%Y%m%dT%H%M%SZ')}-{doc['commit'][:12]}"
    write_evidence(doc, red, out_dir)
    print(f"preflight: {doc['verdict']}")
    for r in results:
        if r["blocking"]:
            print(f"  BLOCKER {r['id']}: {r['status']}")
    print(f"evidence: {out_dir}")
    print(NO_CHANGE)
    return EXIT_BLOCKED if blockers else EXIT_OK


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="OPS-PROD-001 read-only production preflight")
    sub = parser.add_subparsers(dest="command", required=True)
    run_p = sub.add_parser("run")
    run_p.add_argument("--region")
    run_p.add_argument("--commit", help="the full approved commit; the checkout must be clean and at this commit")
    run_p.add_argument("--ami-id")
    run_p.add_argument("--sender-domain")
    run_p.add_argument("--instance-type", default="m6i.large")
    run_p.add_argument("--out")
    verify_p = sub.add_parser("verify")
    verify_p.add_argument("directory")
    verify_p.add_argument("--expect-commit", help="fail unless the evidence was produced at this exact commit")
    sub.add_parser("operations")
    args = parser.parse_args(argv)
    try:
        if args.command == "operations":
            for service, operation in sorted(ALLOWED):
                print(f"{service} {operation}")
            return EXIT_OK
        if args.command == "verify":
            problems = verify_evidence(Path(args.directory), args.expect_commit)
            for problem in problems:
                print(f"FAIL: {problem}")
            print("evidence verified: checksums, redaction and statement intact" if not problems else "evidence NOT verified")
            return EXIT_OK if not problems else 1
        return run(args)
    except Refusal as err:
        print(f"REFUSED: {err}", file=sys.stderr)
        return EXIT_EVIDENCE if "redaction check" in str(err) else EXIT_REFUSED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
