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
