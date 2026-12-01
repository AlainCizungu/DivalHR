# Production provisioning runbook (OPS-PROD-003, Issue #243)

Status: the tooling is merged by the prerequisite pull request of Issue #243. **No AWS resource, image, credential,
DNS change or deployment exists or is authorized by this document.** Each stage below needs its own written,
single-use approval on Issue #243. The launch lock stays CLOSED throughout.

Companion documents: ADR 0048 (topology), ADR 0049 (state and provisioning safeguards), `OPS-PRODUCTION.md`,
`OPS-PRODUCTION-PREFLIGHT.md`, `OPS-PRODUCTION-DNS-EMAIL.md`.

## 1. Rules that apply to every stage

- One approval, one run. The approval reference is consumed before the stage starts, whatever its outcome.
- Every approval is bound to the full 40-character commit that is merged to `origin/main`, its tree and a clean worktree.
- A failed or partial stage is a stop: no retry, import, destroy, recreate or manual edit without a new architecture decision.
- Stop if the projected monthly cost exceeds USD 289, if any destroy or replacement appears, or if an unexpected recurring
  resource or a NAT gateway is introduced. These stops cannot be overridden by a flag.
- Never post secrets, Terraform state, credentials, account ids, ARNs, internal IPs, bucket names, security-group ids or
  hosted-zone ids to GitHub. The tools write redacted evidence and refuse to write a file that carries an identifier.
- No application deployment, image publication, e-mails, users or customer data in this story.

## 2. Stages

| Stage | Tool | Approval needed |
| --- | --- | --- |
| 0 State bootstrap | `ops/production/tfstate.py` | state bootstrap approval |
| 1 Plan | `ops/production/tfplan.py plan` | plan approval (commit, tree, tfvars checksum) |
| 2 Apply | `ops/production/tfplan.py apply` | apply approval (the saved plan checksum and its cost estimate) |
| 3 Infrastructure evidence | `ops/production/infra_evidence.py` | none (read-only) |
| 4 DNS | `ops/production/dns-email.sh` (OPS-PROD-002) | DNS approval |
| 5 Host preparation | `ops/production/ami-build.sh build` | host preparation approval |
| 5A Secrets | `ops/production/secrets-bootstrap.sh` | secrets approval |
| 5B SMTP credentials | `ops/production/smtp_credentials.py` | SMTP credentials approval |

### Stage 0: state bootstrap

`tfstate.py plan` is read-only and reports every collision. `tfstate.py apply` creates the encrypted, versioned, private S3
state bucket, the DynamoDB lock table and their keys only when every name is absent; any existing resource stops it.
`tfstate.py verify` checks the controls. `tfstate.py backend-config` writes the local, untracked backend file.

### Stage 1: plan approval

`tfplan.py plan` validates the operator inputs, runs Terraform 1.9.8 against the remote state, saves the plan and writes
redacted evidence: resource inventory, Terraform and provider versions, plan checksum, the cost projection and the verdict.
It never applies. The plan is unapprovable on any destroy, replacement or non-create action, any resource type outside
`expected-resource-types.txt`, a NAT gateway, an Elastic IP, a key pair, or a projected cost above USD 289.
The prices in the projection are recalled list prices: compare the table with the AWS Pricing Calculator before approving.

### Stage 2: apply approval

`tfplan.py apply` applies exactly the saved plan whose checksum, cost estimate and tfvars checksum were approved, once.
There is no `-auto-approve`, no `-target`, no `-replace`. If Terraform fails midway the tool keeps the state and the evidence
and stops: the recovery is a new architecture decision, never a retry.

### Stage 3: infrastructure evidence

`infra_evidence.py run --commit SHA` performs read-only checks (describe, get, list, lookup operations on a fixed allow-list)
and writes `infra-evidence/<time>/acceptance.md` with `SHA256SUMS`. It covers: no public host address, no key pair, IMDSv2,
Session Manager reachability, security-group and endpoint boundaries, no NAT gateway, deny-by-default routing, flow logs,
encryption and key rotation, bucket controls, empty ECR repositories, least-privilege roles and the operator policy,
CloudTrail evidence, the monitoring alarms and confirmed subscription, the budget, and a probe of the public edge showing only
ports 80 and 443 and no content served. An undecidable check is UNKNOWN and fails the run. The launch lock must read CLOSED.

### Stages 4 to 5B

DNS, host preparation, secrets and SMTP credentials are separate approvals and are not combined with the apply. The host image
is a definition only (`infrastructure/production/ami/`): Packer with a pinned base image, Session Manager, no inbound SSH, no
key pair on the host, every artefact checksum-pinned. CI validates the syntax; building it is Stage 5.
The SMTP credential is created by a script (not Terraform) so the access-key secret never enters Terraform state; the password is
derived in memory and stored straight into Secrets Manager. LAUNCH-003 (Issue #242) owns everything after Stage 5B.

## 3. Operator inputs

The operator keeps a local, untracked tfvars file with the issued certificate, the verified image id, the two availability
zones, the monitored alarm address and `manage_dns = false`. `tfplan.py` refuses placeholders, a wrong region, a budget above
USD 289 and a non-false `manage_dns`. The checksum of this file is part of the plan approval.

## 4. Evidence to post (redacted only)

Stage outputs under `tfstate-evidence/`, `tfplan-evidence/`, `smtp-evidence/`, `infra-evidence/` are git-ignored. Post only the
redacted evidence files and their `SHA256SUMS`. The binary plan, the plan JSON and any output with identifiers stay in the private
directory.

## 5. Stop after OPS-PROD-003

After Stage 3 evidence (and Stages 4 to 5B when each is approved) the story stops and hands over to LAUNCH-003 (Issue #242).
The launch lock is lifted only by that story's own approval.
