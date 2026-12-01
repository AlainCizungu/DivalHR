# ADR 0049: production state and provisioning safeguards

Status: accepted (architecture decision on Issue #243). Date: 2026-12.

## Context

ADR 0048 fixed the controlled-pilot topology and LAUNCH-002 merged its Terraform without applying it. OPS-PROD-003 provisions
that foundation. Terraform 1.9.8 is pinned in CI. The stack had no remote state, no locking, no exact-plan apply, no cost guard,
no secure SMTP-credential tooling, no infrastructure evidence tool and no reproducible host image.

## Decision

1. **State.** Encrypted, versioned, private S3 state with a DynamoDB lock table, each with its own customer-managed key,
   compatible with Terraform 1.9.8. No Terraform upgrade. The backend block is partial; names are supplied by a local, untracked
   `-backend-config` file. The bootstrap is a script that refuses on any collision, so the state does not depend on the stack
   it protects.
2. **Plans.** A plan is saved, inspected as JSON and applied as that exact file, bound to the commit, tree and tfvars checksum.
   Approvals are separate and single use. No `-auto-approve`, `-target`, `-replace` or destroy.
3. **Cost.** A monthly budget with actual and forecast notifications, capped at USD 289 by a variable validation. The plan
   verdict stops above USD 289, on any destroy or replacement, on a resource type outside the reviewed allow-list, or on a NAT
   gateway, Elastic IP or key pair.
4. **SMTP credentials.** Created by a script outside Terraform, derived in memory, stored directly in Secrets Manager.
5. **Evidence.** A read-only acceptance tool on a fixed allow-list of read operations, with redaction by construction and a
   scan that refuses to write an identifier.
6. **Host image.** A Packer definition with a pinned base image, Session Manager, checksum-pinned artefacts and a final
   SSH removal. Defined here; built only under the host preparation approval.

## Consequences

- No AWS resource, image, credential, DNS change or deployment is authorized by this decision.
- Pricing in the projection is recalled, not live; the founder compares it before approving an apply.
- CI cannot run `terraform plan` (no credentials), so plan-time rules are tested with fixture plans.
- A failed stage is a stop that needs a new decision; the tools do not self-heal.
