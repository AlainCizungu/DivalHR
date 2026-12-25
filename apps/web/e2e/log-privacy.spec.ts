import { expect, test } from '@playwright/test';
import { CORE_API, typeSecret } from './support';
import { LOG_PROBES } from './log-probes';

// LAUNCH-003 follow-up (Issue #242, launch gate): end-to-end log privacy. This test only SENDS the
// synthetic probe values of log-probes.ts through the real stack: an evaluation request through the
// form, a replay and a honeypot hit through the API, and a failed sign-in with a wrong password.
// The proof is the next CI step, which captures every service log and runs hygiene.ts over it: a
// probe value, a seed password, a token or a session cookie in any log fails the job.
//
// All values are SYNTHETIC (example.test, invented names).

test.describe.configure({ retries: 0 });

const BODY = {
  intent: 'EVALUATION',
  contactName: LOG_PROBES.contactName,
  workEmail: LOG_PROBES.workEmail,
  organization: LOG_PROBES.organization,
  operatingCountry: 'CD',
  workforceBand: 'FROM_50_TO_199',
  interests: ['CORE_HR'],
  message: LOG_PROBES.message,
  acknowledgment: true,
  privacyNoticeVersion: 'EVALUATION-PRIVACY-1',
  consentVersion: 'EVALUATION-REQUEST-CONSENT-1',
  locale: 'en',
  faxNumber: '',
} as const;

test('an evaluation request, its replay and a honeypot hit leave no personal data for the log check', async ({
  page,
  request,
}) => {
  await page.goto('/evaluation?intent=evaluation');
  await page.getByLabel('Your name').fill(LOG_PROBES.contactName);
  await page.getByLabel('Work email').fill(LOG_PROBES.workEmail);
  await page.getByLabel('Organization').fill(LOG_PROBES.organization);
  await page.getByLabel('Where you operate').selectOption('CD');
  await page.getByLabel('Approximate workforce size').selectOption('FROM_50_TO_199');
  await page.getByLabel('Core HR and employee records').check();
  await page.getByLabel('Message').fill(LOG_PROBES.message);
  await page.getByRole('checkbox', { name: /I have read the privacy notice/u }).check();
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByTestId('evaluation-confirmation')).toBeVisible();

  const key = `log-probe-${Date.now().toString(36)}-key-0001`;
  const headers = { 'Idempotency-Key': key };
  const first = await request.post(`${CORE_API}/public/evaluation-requests`, {
    headers,
    data: { ...BODY, workEmail: 'logprobe-second@example.test' },
  });
  expect(first.status()).toBeLessThan(300);
  const replay = await request.post(`${CORE_API}/public/evaluation-requests`, {
    headers,
    data: { ...BODY, workEmail: 'logprobe-second@example.test' },
  });
  expect(replay.status()).toBe(first.status());
  expect(replay.headers()['idempotent-replayed']).toBe('true');

  const honeypot = await request.post(`${CORE_API}/public/evaluation-requests`, {
    headers: { 'Idempotency-Key': `${key}-honeypot` },
    data: { ...BODY, workEmail: 'logprobe-honeypot@example.test', faxNumber: 'bot' },
  });
  expect(honeypot.status()).toBeLessThan(500);
});

test('a failed sign-in with a wrong password leaves the password out of every log', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await page.getByRole('main').getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/realms\/divalhr-dev\/protocol\/openid-connect\/auth/u);
  await page.locator('#username').fill(LOG_PROBES.unknownUser);
  await typeSecret(page, '#password', LOG_PROBES.wrongPassword);
  await page.locator('#kc-login').click();
  await expect(
    page
      .locator(
        '#input-error, #input-error-username, [role="alert"], [class*="alert"], [class*="feedback"]',
      )
      .first(),
  ).toBeVisible();
  await expect(page.locator('body')).not.toContainText(LOG_PROBES.wrongPassword);
});

test('a failed sign-in and a password-reset request leave the attempted address out of every log', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await page.getByRole('main').getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/realms\/divalhr-dev\/protocol\/openid-connect\/auth/u);
  // The failed sign-in above names LOG_PROBES.unknownUser; this adds a reset request for another
  // unknown address. Keycloak's event log keeps the event type, realm, client and error, never
  // either address, the client's exact IP address or an authorization code.
  // Canary values in the request-derived fields the event log does record: an unknown client ID and
  // protocol values (response type and mode, grant type). The listener must log placeholders.
  const identity = new URL(page.url()).origin;
  const realmBase = `${identity}/realms/divalhr-dev/protocol/openid-connect`;
  const unknownClient = await page.request.get(
    `${realmBase}/auth?client_id=${LOG_PROBES.clientCanary}&response_type=code&scope=openid`,
  );
  expect(unknownClient.status()).toBeLessThan(500);
  const badProtocol = await page.request.get(
    `${realmBase}/auth?client_id=divalhr-web&response_type=${LOG_PROBES.protocolCanary}` +
      `&response_mode=${LOG_PROBES.protocolCanary}&scope=openid`,
  );
  expect(badProtocol.status()).toBeLessThan(500);
  const badGrant = await page.request.post(`${realmBase}/token`, {
    form: {
      client_id: LOG_PROBES.clientCanary,
      grant_type: LOG_PROBES.protocolCanary,
    },
  });
  expect(badGrant.status()).toBeLessThan(500);
  await page.locator('a[href*="reset-credentials"]').click();
  await page.waitForURL(/\/login-actions\/reset-credentials/u);
  await page.locator('#username').fill(LOG_PROBES.resetAddress);
  await page.locator('form [type="submit"]').first().click();
  await expect(
    page.locator('#kc-info-message, [role="alert"], .pf-v5-c-alert').first(),
  ).toBeVisible();
});
