# ADR 0050: free-evaluation intake and the sign-on journey

Status: proposed (LAUNCH-003, Issue #242; for architecture review). Date: 2026-12.

AWS execution and live acceptance are blocked pending billing investigation and account reinstatement. Nothing in this
decision was run against AWS, Route 53, ACM, SES or any deployed environment.

## Context

LAUNCH-004 and LAUNCH-004B published a commercial site whose only conversion was a demo mailto, and left sign-in to the stock
Keycloak pages. Visitors could not tell which countries are served, could not ask for a free evaluation, and met an
unbranded, English-biased sign-in with no password recovery.

## Decision

1. **Country coverage (E1).** One approved source, `country-coverage.json`: the Democratic Republic of the Congo is
   controlled onboarding for core HR and workforce, payroll and statutory processing are not yet available; every other
   country is inquiry-only with "Ask about availability in your country". No wider list. The page, structured data
   (`areaServed`) and a truth test all read this file.
2. **Evaluation intake (E2).** `POST /api/v1/public/evaluation-requests` and one bilingual form at `/evaluation`
   (`?intent=evaluation|demo|availability`). It creates a lead record only: no tenant, account, invitation or e-mail send.
   Strict parsing (unknown properties refused, 8 KiB body cap, closed enums, country list shared with partner onboarding),
   honeypot, per-IP bucket and per-address hourly limit, mandatory idempotency key, AES-GCM contact ciphertext with HKDF
   subkeys and a keyed digest (no plaintext e-mail at rest, in logs or in audit), immutable-except-status rows, a
   `notification_state` outbox marker and a privacy-safe audit action. One lifecycle (RECEIVED, CONTACTED, CLOSED). No CRM.
   Identical receipt shape whether the address was seen before (anti-enumeration).
3. **Sign-on theme (E3).** A `divalhr` login theme extending `keycloak.v2`: stylesheet and message files only, so Keycloak's
   templates, focus handling and form semantics stay its own. English and French define the same keys (tested). It is
   delivered by the Keycloak image only; compose mounts nothing but the realm import. Self-registration stays off.
4. **Password recovery (E4).** The development realm turns recovery on, with a 15-minute single-use link
   (`actionTokenGeneratedByUserLifespan`). Every failed sign-in, including locked and disabled accounts, shows one generic
   text; the reset confirmation never says whether the address matched. The reset flow no longer offers to re-enroll an
   authenticator by e-mail alone (the built-in `reset-otp` step is not used), so a mailbox cannot replace MFA. Correction (follow-up PR, launch gate): disabling that step also removed every second-factor check, and the browser test showed a privileged user signed in after an e-mail reset with no code. `Reset - Conditional OTP` is now CONDITIONAL with `conditional-user-configured` and `auth-otp-form`, so a reset needs the link and the current code and never re-enrols the authenticator; the `verify-realm` rule `password-reset-keeps-second-factor` pins it. `verify-realm` gains the
   rule `sign-in-theme-and-recovery`.
5. **Invitations (E5).** An unusable link (expired, replaced, revoked, used or malformed) keeps one answer, and now offers a
   single safe next step: sign in, or use "Forgot your password?", or ask the administrator. The page still never says why.

## Scope A measurements (carried LAUNCH-004B findings)

Method: the production build served by `vite preview`, headless Chromium, 4x CPU throttle, 150 ms latency and 1.6 Mbit/s
down, a Pixel 5 profile for mobile. These are lab figures from the build, not the deployed release; the deployed figures
need the separately approved hr-dev run.

- **A1 layout shift.** The cause is the lazy page boundary on the anonymous home: the commercial frame (header, footer)
  renders at once, so the footer sat under a four-line skeleton and moved when the page arrived. The whole shift was that one
  footer move (0.562 desktop, 0.754 mobile, reproducing the deployed 0.562). The commercial page is now imported, not lazy
  (about 24 KB of a 2.4 MB bundle), so frame and page appear together: CLS 0 on both profiles. No spacer, delay or hidden
  footer is used. The hero image requests start the moment the main bundle arrives. LCP is unchanged under this throttle
  (about 3.7 to 3.8 s): the remaining bottleneck is the 2.4 MB (567 KB gzip) application bundle that every route downloads
  before anything renders. Reaching 2.5 s needs the signed-in application split out of the anonymous entry, a larger change
  proposed as its own story.
- **A2 French header.** At 1440 px the French row already fitted with 40 px to spare, so any wider fallback font wrapped it
  (the deployed Linux browser falls back to a wide font). The header row is now 90 rem wide (page content stays at 84 rem),
  the link padding and gaps are tighter and the nav font is 0.9 rem; nothing is abbreviated, hidden or moved to a second band.
  French at 1440 px has 180 px to spare in the default font and 22 px in the widest installed fallback (DejaVu Sans); English has
  more. The menu below the desktop breakpoint and Sign in from 640 px are unchanged. Between 1344 px (where the full navigation starts) and about 1400 px, the widest fallback font can still wrap the French row; the requirement is 1440 px.
- **A3 wording guard.** The guard checks rendered text, accessible names, alt text, title, description and visitor-readable
  metadata, and skips URL-valued metadata such as the share image; the asset is not renamed.

## Boundary

`infrastructure/production/` and `ops/production/` are untouched. Production mail, the production realm render and real
endpoints are interfaces and documented follow-ups, not changes in this decision.

## Follow-ups (after the freeze, separate PRs and approvals)

- **Production realm.** Apply the same settings in `ops/production/render-realm.py`: `loginTheme=divalhr`, `resetPasswordAllowed`,
  the 900-second link lifespan, the `Reset - Conditional OTP` sub-flow with `auth-otp-form` (see the correction above) and the `divalhrSignInFailed` texts; add the
  theme to the production image manifest. Not done here by rule.
- **Existing realms** (hr-dev `divalhr-test`) are not re-imported by Keycloak: set the theme, recovery and lifespan through the
  admin console or API, then run `pnpm realm:verify`.
- **Live proof, blocked.** After a reset the session's level of authentication must still demand the second factor for
  privileged roles (the web client's `minimum.acr.value`); this is believed to hold and must be shown in a real Keycloak run.
  Addendum (follow-up PR): `e2e/password-recovery.spec.ts` asserts this in the CI stack (dev realm); the same check on hr-dev and
  production stays part of live acceptance and is blocked with AWS.
  Per-address throttling of reset e-mails relies on Keycloak's own brute-force settings until production mail exists.
- **Intake notification.** Delivering `notification_state=PENDING` rows to the sales mailbox needs the production mail interface.
