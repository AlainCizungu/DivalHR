# OPS-PRODUCTION-DNS-EMAIL: production DNS, ACM and SES identity

Story: OPS-PROD-002 (Issue #235), following the merged OPS-PROD-001 preflight ([OPS-PRODUCTION-PREFLIGHT](OPS-PRODUCTION-PREFLIGHT.md)).
Region: **`us-east-1`** only. Names: `divalhr.com` (commercial site), `www.divalhr.com` (redirect to the apex), `app.divalhr.com`
(the application) and `mail.divalhr.com` (the SES custom MAIL FROM only). `hr-dev.dival.ai` is not touched and no value is
copied from it.

The tool `ops/production/dns-email.sh` (`dns-email.py`) clears the DNS, ACM and SES blockers that the preflight found. It is the
**first production-account mutation**: unlike the preflight it writes to AWS, but only through an exact write allow-list, in
resumable stages, with one-run approvals, and it ends every report with

`NO SMTP CREDENTIAL WAS CREATED; NO EMAIL WAS SENT; NO TERRAFORM OR PROVISIONING WAS RUN`

It never automates the registrar. The owner changes the GoDaddy nameservers by hand.

## 1. Decisions

1. Route 53 becomes authoritative for `divalhr.com`. GoDaddy parking or forwarding records are **not** copied.
2. One public ACM certificate in `us-east-1` for exactly `divalhr.com`, `www.divalhr.com` and `app.divalhr.com`. No wildcard.
3. SES identity `divalhr.com` with Easy DKIM, requested as exactly `NextSigningKeyLength=RSA_2048_BIT` (the SES v2 enum; the shortened `RSA_2048` is invalid and refused).
4. Custom MAIL FROM `mail.divalhr.com` with `BehaviorOnMxFailure=REJECT_MESSAGE` (fail closed).
5. MAIL FROM SPF `v=spf1 include:amazonses.com -all`, plus the SES-required MX record.
6. DMARC `v=DMARC1; p=none; pct=100; adkim=r; aspf=r`. No aggregate-report address in this story.
7. SES use: transactional invitation, account, security and workflow notices only. No marketing, no purchased contacts, no payroll
   or financial data in message bodies; initial volume below 100 messages a day.
8. The monitored SES contact is an operator-local secret input (`OPS_SES_CONTACT`). The business website sent with the request is
   `https://dival.ai`. Neither the contact nor the request text is ever written to Git, to evidence or to a command line.
9. Creating the hosted zone starts a standing charge of about USD 0.50 per month (plus query charges). The tool records the start
   timestamp in UTC and local time.

## 2. Run it

From a **clean checkout of the exact approved merged commit** (a dedicated worktree that stays in place until the story ends, so the
local state survives between stages), with the operator's own AWS CLI credentials and the effective region `us-east-1`:

```bash
git fetch origin main
git worktree add --detach "$HOME/divalhr-ops-<commit12>" <approved 40-character commit>
cd "$HOME/divalhr-ops-<commit12>"
export AWS_DEFAULT_REGION=us-east-1 AWS_REGION=us-east-1
C=<approved 40-character commit>

OPS_APPROVAL=<reference 1> bash ops/production/dns-email.sh inspect                 --region us-east-1 --commit "$C"
OPS_APPROVAL=<reference 2> bash ops/production/dns-email.sh prepare-dns-email       --region us-east-1 --commit "$C"
# MANUAL: replace the GoDaddy nameservers with the four values in the local nameservers.txt (section 4), then wait
bash ops/production/dns-email.sh verify-delegation                                   --region us-east-1 --commit "$C"
OPS_APPROVAL=<reference 3> OPS_SES_CONTACT=<monitored address> \
  bash ops/production/dns-email.sh submit-ses-production-access                      --region us-east-1 --commit "$C"
bash ops/production/dns-email.sh verify                                              --region us-east-1 --commit "$C"
bash ops/production/dns-email.sh check-evidence <evidence directory> --expect-commit "$C"
```

`--region` and `--commit` are mandatory. Before any AWS call every stage refuses (exit 2, zero writes) unless the region is exactly
`us-east-1` (also as the effective AWS CLI region, with no endpoint override), `HEAD` is exactly the approved commit, the commit is on
`origin/main`, and there is no uncommitted or untracked change under the production paths. The evidence records the commit, its tree,
`clean checkout` and the tool checksum, and `check-evidence --expect-commit` rejects a report from another commit.

**One-run approval.** `OPS_APPROVAL` is an operator reference (8 to 120 characters). `inspect`, `prepare-dns-email` and
`submit-ses-production-access` require it. The two mutating stages consume it **before their first write**, by recording its hash in
a local ledger, so the same approval can never authorize a second run. A refused or blocked run that wrote nothing consumes nothing, and
a run that finds everything already in place needs no approval to complete. A part-way failure is resumed with a new approval.

**Sanitized environment.** The tool reads `OPS_APPROVAL` and `OPS_SES_CONTACT` once at start-up and then removes every `OPS_` variable
from its own process environment. Every child process (`aws`, `dig`, `git` and the shared binding helper) receives a sanitized
environment that keeps only the AWS credential and region variables and the basics needed to run (`PATH`, `HOME`, locale, proxy and
CA settings), so neither the approval nor the contact can reach a child process. The SES payload file is mode 0600 and is removed in
a `finally` block, whether or not the call succeeds.

Exit codes: `0` stage complete; `3` blocked (the result is recorded, nothing is recreated); `2` refused; `4` the redaction check
failed and nothing was written.

## 3. Stages

| Stage | Writes | What it does |
| --- | --- | --- |
| `inspect` | none | Validates the caller identity (never printed); reads the hosted zone, certificates and SES identity; inspects public NS, SOA, A, AAAA, CNAME, MX, TXT and CAA facts as counts only; refuses ambiguity or unrelated resources; creates the mode-0700 state directory bound to the commit and region |
| `prepare-dns-email` | yes | Re-reads everything, stops before any write on a foreign or ambiguous resource, then, idempotently: creates one public hosted zone, requests one exact three-name certificate, creates the SES identity, configures the fail-closed custom MAIL FROM, and creates only the approved records. Writes the four Route 53 nameservers to a local file |
| `verify-delegation` | none | Public delegation must match the Route 53 zone on two public resolvers (`MATCH`/`MISMATCH`) and the zone SOA must be answered authoritatively |
| `submit-ses-production-access` | one | Only after delegation `MATCH` and SES identity, DKIM and MAIL FROM readiness (bounded wait): submits **once** for transactional mail, English, low volume. Never resubmits a pending, approved or denied request |
| `verify` | none | Requires `prepare-dns-email`, `verify-delegation` and `submit-ses-production-access` to be `DONE`. Bounded wait for the certificate to reach `ISSUED` with exactly the three names; SES identity, DKIM and MAIL FROM `SUCCESS`; fail-closed MAIL FROM; the public DMARC, MAIL FROM MX and SPF facts exist; the production-access status. A timeout blocks and never recreates |

A stage runs only after its prerequisites are `DONE` (`prepare-dns-email` after `inspect`; `verify-delegation` and `verify` after
`prepare-dns-email`; submission after `verify-delegation`; final `verify` after all three of `prepare-dns-email`, `verify-delegation` and `submit-ses-production-access`). A blocked `inspect` must be fixed and re-run first.

Records created (all `CREATE`, TTL 300, only when missing, never overwritten): three ACM validation CNAMEs, three SES Easy-DKIM
CNAMEs, the `mail.divalhr.com` MX and SPF TXT, and the `_dmarc.divalhr.com` TXT. **No** apex, `www` or `app` A, AAAA, ALIAS or CNAME
record is created: those wait for the provisioning story.

## 4. The manual registrar handoff (GoDaddy)

After `prepare-dns-email` the tool stops and prints the path of the operator-local `nameservers.txt` (mode 0600, four hosts). It is
**not** printed, posted or put in evidence. The owner signs in to GoDaddy and replaces the domain's nameservers with those four values
by hand, then waits for propagation and runs `verify-delegation`. The tool never asks for registrar credentials, never calls a registrar
API, and does not enable forwarding, parking, e-mail or DNSSEC. If delegation succeeds and a later stage fails, the valid DNS is
preserved and the blocker is reported.

## 5. The exact AWS inventory

`python3 ops/production/dns-email.py operations` prints it. **Writes (six):** Route 53 `create-hosted-zone` and
`change-resource-record-sets`; ACM `request-certificate`; SES v2 `create-email-identity`,
`put-email-identity-mail-from-attributes` and `put-account-details`. **Reads (eight):** STS `get-caller-identity`; Route 53
`list-hosted-zones-by-name`, `get-hosted-zone` and `list-resource-record-sets`; ACM `list-certificates` and `describe-certificate`;
SES v2 `get-email-identity` and `get-account`. Public DNS is read with `dig` only. Each operation has its own list of permitted flags
and values (for example, a certificate request must name exactly the three names with DNS validation; a change batch may hold only the
approved names and types). Anything else, including any delete, credential, send-email, IAM, Terraform or other-service path, is refused
before a process starts. Contact and request text go to the CLI through a mode-0600 file that is removed after the call, never through
the command line.

## 6. Idempotency and recovery

- The hosted-zone caller reference and the certificate idempotency token are stable; the workflow's own zone is recognised by its
  caller reference, its certificate and identity by an intent recorded in local state **before** each write.
- Local fingerprints are persisted before the next stage; an existing resource that does not match is a stop, never a replacement.
- **An uncertain SES request is never reported as submitted.** AWS is the authority: a `PENDING` or `APPROVED` account is reported and never
  resubmitted. A locally confirmed write that AWS does not show yet is `SUBMITTED`. A local intent **without** confirmation (the call timed
  out or failed, or its response was lost) with nothing visible in AWS is `UNKNOWN` and blocking: "delivery uncertain; do not resubmit
  without a new architecture decision". The confirmation is persisted before the evidence is written. An absent production-access
  request blocks final verification; a pending one does not, because the review is external.
- No automatic deletion or rollback. A foreign, ambiguous or conflicting resource stops the run and needs a new decision.

## 7. Evidence

Each stage writes `report.json`, `report.md` and `SHA256SUMS` (read-only) into the operator-local state directory (ignored by Git):
the commit and tree, region and timestamps, stage results and transitions, created and resumed counts, delegation `MATCH`/`MISMATCH`,
ACM exact coverage and status, SES readiness statuses, the production-access status (`SUBMITTED`, `APPROVED`, `PENDING` or `DENIED`),
operation names and counts, the charge start timestamp, and the statement above. The finished text is scanned and refused for account
ids, ARNs, hosted-zone ids, nameservers, validation names and values, DKIM tokens, e-mail addresses, registrar names, and every exact
value the run saw (including the contact). Only the redacted `report.md` is posted to GitHub.

## 8. Not part of this story

SMTP or IAM credentials, sending any e-mail, any Terraform command, the VPC, endpoints, load balancer, WAF, EC2, EBS, KMS, S3, ECR,
Secrets Manager, CloudWatch or application resources, image publication, deployment, the launch lock, a wildcard certificate, and any
change to `hr-dev.dival.ai`. The hosted-zone id and the certificate identifier are later copied by the operator into the untracked
`terraform.tfvars` under the provisioning story; they never enter Git.
