# OPS-PRODUCTION-PREFLIGHT: the read-only us-east-1 production preflight

Story: OPS-PROD-001 (Issue #233), following the merged LAUNCH-002 environment ([OPS-PRODUCTION](OPS-PRODUCTION.md), ADR 0048).

The preflight discovers and validates the prerequisites of the controlled-pilot production environment in **`us-east-1`**.
It is an operator-run tool. It creates, changes and deletes **nothing** in AWS, DNS, ACM, SES, GitHub or the running
hr-dev environment, and it never runs Terraform. Every report ends with the statement
`NO AWS/DNS/ACM/SES RESOURCE WAS CHANGED`.

Production names: `divalhr.com` (commercial site), `www.divalhr.com` (redirect to the apex), `app.divalhr.com` (the
application). `hr-dev.dival.ai` stays synthetic-only and untouched; no production value is ever copied from it.

## 1. Run it

On the operator's workstation, from a **clean checkout** of the approved release, with the operator's own AWS CLI
credentials and a default region of exactly `us-east-1`:

```bash
bash ops/production/preflight.sh run --region us-east-1 --commit <approved 40-character commit> \
  --ami-id <candidate image> --sender-domain <approved sender domain>
bash ops/production/preflight.sh verify preflight-evidence/<run directory> --expect-commit <approved commit>
```

`--commit` is mandatory and must be the full 40-character approved commit. Before any AWS call the tool refuses
(exit 2) unless `HEAD` is exactly that commit, the commit is an ancestor of `origin/main`, and there is no uncommitted or
untracked change under `ops/`, `infrastructure/` or the preflight test. The evidence records the commit, its tree, the
`clean checkout` fact and the checksum of the tool itself, so a report cannot describe code other than the approved
release. `verify --expect-commit` rejects evidence from a different commit.

`--region` is mandatory and has no default. The tool refuses (exit 2, no AWS call) when it is missing, when the
effective AWS CLI region (`AWS_REGION`, `AWS_DEFAULT_REGION` or the configured profile) differs from it, or when an AWS
endpoint override is set. The candidate image and the sender domain are operator inputs: without them the corresponding
results are `MISSING`. The preflight never picks a public image. The sender domain is a lower-case domain name, never an e-mail
address; it and the AMI id are validated the same way whether they come from a flag or from `PREFLIGHT_SENDER_DOMAIN` /
`PREFLIGHT_AMI_ID`, and a malformed value, an address, a test host such as `hr-dev.dival.ai` or a multi-line value is
refused before any AWS call. `--instance-type` defaults to `m6i.large`, the Terraform default.

Exit codes: `0` no blocker, `3` blockers found (the evidence is still written), `2` refused, `4` the redaction check
failed (nothing was written). Evidence goes to `preflight-evidence/` (ignored by Git).

## 2. What it checks

Every AWS call goes through one allow-list in `preflight.py` (`python3 ops/production/preflight.py operations` prints it):
only `describe-`, `list-` and `get-` operations that return metadata, never a secret, a credential or a certificate body.
`secretsmanager get-secret-value`, `ssm get-parameter*`, `acm get-certificate` and the like are not on it, and a guard also
rejects any operation name that contains a verb of change. Mutation permissions are never probed by attempting a write.

| Section | Result words | Check |
| --- | --- | --- |
| 1 Identity and region | `PASS`, `FAIL`, `UNKNOWN` | Valid `sts:GetCallerIdentity` (the account id is never recorded); effective region equals the explicit region; at least two usable availability zones (only the zone suffixes and counts are recorded); every read call the preflight needs is permitted |
| 2 DNS and certificate | `PASS`, `ABSENT`, `AMBIGUOUS`, `INCOMPLETE` | One public hosted zone for `divalhr.com`; an **ISSUED** ACM certificate in the region whose names include **all three exact names** (a wildcard or two names is `INCOMPLETE`) |
| 3 SES | `VERIFIED`, `PENDING`, `ABSENT`, `SANDBOX`, `DISABLED`, `PASS`, `MISSING` | The `email-smtp` VPC endpoint service; sending identity of the sender domain; production access (not sandbox); sending enabled; DKIM; DMARC from a public DNS TXT lookup. SPF readiness (`spf_aligned`) needs a **verified custom MAIL FROM** subdomain of the sender domain with its own SPF record: a record on the sender domain alone does not make SES mail SPF-aligned, so it is reported only as information (`spf_domain_record`). DMARC can still pass through aligned DKIM. No token or record value is printed; no SMTP credential is created or read |
| 4 Infrastructure | `PASS`, `INCOMPLETE`, `ABSENT`, `FAIL`, `COLLISION`, `UNKNOWN` | The interface endpoint services named in `network.tf` (9 platform + SES) and the S3 gateway service; the instance type offered in two candidate zones and one host zone with every endpoint service; reachability of the ALB, WAFv2, EBS gp3, KMS, S3, ECR, Secrets Manager, SSM, CloudWatch, SNS, Route 53 health check and DLM APIs; no existing `divalhr-prod` resource in 22 resource families |
| 5 AMI | `PASS`, `FAIL`, `MISSING`, `NOT_PROVEN` | Candidate image `available`, architecture matches the instance type, EBS-backed, root snapshot (an encrypted root can be made at launch), ENA, not deprecated |
| 6 Quotas | `OK`, `LOW`, `UNKNOWN` | EC2 vCPUs, VPCs, interface endpoints per VPC, internet gateways, ALBs, gp3 storage, WAF web ACLs, ECR repositories, SES sending limit; EIP and NAT (expected none: the Terraform creates none) |
| 7 Terraform inputs | `PASS`, `MISSING`, `NOT_RUN` | Inputs without a default, `manage_dns` default `false`, the placeholder template, which inputs are still unverified |

Anything that is not `PASS`, `OK` or `VERIFIED` blocks provisioning (fail closed), except the informational lines
(`INFO`, `NOT_PROVEN`, `NOT_RUN`). A denied permission is `UNKNOWN`, never a pass. Quotas count the needed amount against
the account limit and the existing inventory the preflight read; usage by other workloads that it cannot see is not
subtracted, which is why a `LOW` or `UNKNOWN` quota is only a blocker to resolve with the console, not a measurement.

The Terraform defines **ten** interface endpoints, not nine: `ssm`, `ssmmessages`, `ec2messages`, `secretsmanager`,
`kms`, `logs`, `monitoring`, `ecr.api`, `ecr.dkr` and `email-smtp`. The preflight reads the list from `network.tf`, so it
cannot drift from the Terraform.

## 3. Sequencing correction: the certificate comes before provisioning

The HTTPS listener of the load balancer needs `certificate_arn` when Terraform applies. An **issued ACM certificate is
therefore required before provisioning**: it is requested and DNS-validated first, as its own approved step. The earlier
runbook wording, which placed certificate validation after provisioning, was wrong and is corrected in
[OPS-PRODUCTION](OPS-PRODUCTION.md) section 4. The preflight never requests a certificate and never changes DNS.

## 4. Redaction and evidence

`report.json`, `report.md` and `SHA256SUMS` hold the release commit inspected, the region, the timestamp, the results,
the blocking prerequisites, the AWS operations invoked, and the statement `NO AWS/DNS/ACM/SES RESOURCE WAS CHANGED`.
Results are fixed words and counts. Before anything is written the finished text is scanned for account ids, ARNs,
hosted-zone ids, AMI ids, other resource ids, e-mail addresses, DNS validation values and access keys, and for the exact
account id, ARNs, zone ids, certificate ARNs and AMI id the run saw; any match refuses the write. AWS error text is
classified and dropped, never printed. `preflight.sh verify` re-checks the checksums, the statement, the redaction scan and
that the verdict matches the blockers; the files are written read-only.

## 5. Baked-image requirements (proven on the launched host, not by the preflight)

Image metadata cannot show what is installed. Each tool below is proven later on the launched host; none is claimed by
the preflight. From [OPS-PRODUCTION](OPS-PRODUCTION.md) section 2 and the `ami_id` variable:

- [ ] Docker Engine and the Compose plugin
- [ ] AWS CLI v2
- [ ] git
- [ ] Python 3
- [ ] curl
- [ ] OpenSSL
- [ ] Node.js 24.21 or newer within 24.x (`>=24.21.0 <25`; final realm verification needs it)
- [ ] SSM agent (Session Manager is the only access path; there is no SSH)
- [ ] CloudWatch agent (named by the `ami_id` variable; the host has no internet to install it)

The preflight reports only a hint about the base image family; the SSM agent being present is confirmed when the instance
registers with Systems Manager.

## 6. Monthly planning estimate (us-east-1)

**This is a planning estimate, not an invoice or a promise.** It uses recalled public list prices (On-Demand, no savings
plan, 730 hours a month) that were **not** re-verified against the live price lists when this was written. Re-check every
line in the AWS Pricing Calculator before provisioning. It excludes tax, a support plan, the domain registration, and the
engineering time. The shape is the controlled-pilot design of ADR 0048: one `m6i.large` host in one zone, a two-zone
load balancer with WAF, a 40 GB root and 100 GB data volume, ten interface endpoints in one zone, no NAT gateway, no
Elastic IP.

| Item | Assumption | Low USD | High USD |
| --- | --- | ---: | ---: |
| EC2 `m6i.large` host | USD 0.096 per hour, 730 hours | 70 | 70 |
| **Ten interface VPC endpoints** | one zone each, USD 0.01 per endpoint-hour, plus data processing; the nine platform endpoints and SES SMTP | 73 | 80 |
| Application Load Balancer | USD 0.0225 per hour plus about one to three load capacity units | 22 | 35 |
| ALB public IPv4 addresses | two addresses, USD 0.005 per address-hour | 7 | 7 |
| WAF | one web ACL and six rules, plus requests and logging | 11 | 14 |
| EBS volumes (gp3) | 140 GB at USD 0.08 per GB-month | 11 | 11 |
| EBS snapshots | daily, 14 kept, incremental | 5 | 20 |
| KMS | one customer-managed key plus requests | 2 | 4 |
| Secrets Manager | up to about 30 secrets at USD 0.40, plus calls | 4 | 12 |
| CloudWatch | 18 alarms, custom host metrics, log ingestion and storage (flow, WAF and host logs) | 8 | 20 |
| Route 53 | one hosted zone and one HTTPS health check | 4 | 4 |
| ECR | five repositories, a few GB | 1 | 2 |
| S3 | backup and evidence buckets, a few GB | 1 | 3 |
| Data transfer out | pilot volume, after the monthly free allowance | 0 | 5 |
| SES and SNS | transactional volume of a pilot | 0 | 2 |
| **Total** |  | **219** | **289** |

The **ten interface endpoints are the largest fixed cost** (about USD 73 a month, slightly more than the host itself)
and they are paid whether or not the pilot has traffic. They exist because the private subnet has no internet route: each
AWS service the host needs is reached through its own endpoint, and mail leaves only through the SES SMTP endpoint.
Removing one is a design change, not a saving to take lightly. The ALB public addresses and the one hosted zone are the
other fixed items; the host and endpoints together are roughly half to two thirds of the total. The range is consistent with the
earlier USD 200 to 300 note in [OPS-PRODUCTION](OPS-PRODUCTION.md) section 13.

## 7. Terraform inputs and plan readiness

`infrastructure/production/terraform/operator.tfvars.example` lists the inputs with **placeholders only**: `region =
"us-east-1"`, exactly two availability zones (the first is the host zone), the candidate `ami_id`, the issued
`certificate_arn`, `hosted_zone_id` only if DNS management is later approved, `manage_dns = false`, the alarm address, the
SMTP submission port (587), and the sizing and retention defaults. The operator copies it to an untracked
`terraform.tfvars` (`*.tfvars` is ignored) and fills it from the values the preflight verified. Real identifiers are never
committed, and no value is copied from hr-dev.

`init -backend=false` and `validate` already run in CI (`production infrastructure`). A refresh-disabled plan is a
**separate, explicitly gated** step, never part of the preflight:

```bash
PREFLIGHT_REGION=us-east-1 bash ops/production/plan-readiness.sh terraform.tfvars   # init and validate only
PREFLIGHT_ALLOW_PLAN=yes PREFLIGHT_REGION=us-east-1 \
  PREFLIGHT_APPROVED_COMMIT=<40-character commit> PREFLIGHT_PLAN_APPROVAL=<approval reference> \
  PREFLIGHT_TFVARS_SHA256=<sha256 of terraform.tfvars> \
  bash ops/production/plan-readiness.sh terraform.tfvars                              # plan, when a gate authorizes it
```

A plan is bound to three things: the approved commit (clean checkout, on `origin/main`), a **one-run approval** reference,
and the checksum of the exact `terraform.tfvars`. The approval is recorded in a local ledger before Terraform runs, so
the same approval cannot plan twice, even when the plan fails; a changed tfvars file needs a new checksum and a new
approval.

It refuses to plan (exit 3, `NOT RUN`) until every operator input exists and no placeholder remains. It works in a
throw-away copy of the Terraform directory with no backend, no state file and no plan file, runs
`plan -refresh=false -lock=false`, prints only the plan summary line, and fails if the plan changes or destroys
anything. It never runs `apply`. Terraform reads the caller identity as a data source, which is a read-only call.

## 8. Stop conditions

Stop and report, without widening scope, when: the hosted zone is missing or ambiguous; the certificate is absent or
incomplete; the SES endpoint service or a required AWS API is unavailable; SES is sandboxed or the identity is
unverified; no candidate image exists; a quota is low or unknown in a way that can block provisioning; an existing
`divalhr-prod` resource collides; or the Terraform cannot be planned without a production write.

## 9. What remains separately gated

Requesting the certificate, any DNS change, SES identity, SMTP credential or production-access request, provisioning,
image publication, deployment, any Terraform plan against real inputs, and the launch lock.
