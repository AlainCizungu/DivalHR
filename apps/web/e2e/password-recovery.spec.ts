import { expect, test, type Page } from '@playwright/test';
import { CORE_API, USERS, enterCode, mailTo, openSecretLink, typeSecret } from './support';

// LAUNCH-003 follow-up (Issue #242, launch gate): password recovery against the real Keycloak.
//
//   1. the confirmation never reveals whether the address has an account;
//   2. a privileged user who resets the password by e-mail is NOT signed into the application
//      without the second factor: Keycloak must stop at the authenticator step, the application
//      receives no code or token until the current code is entered, and then the user is signed in;
//   3. the reset link works once: a second use shows the expired-link page.
//
// `dev-platform-recovery` exists only for this test (published development seed, platform-admin,
// own TOTP). The reset sets the same password again so the test can run twice against one stack.
// The password is typed through the DOM (typeSecret) and the link is opened without showing it in a
// step. The authenticator step is never completed: only its presence is asserted.

const [RECOVERY_USER, RECOVERY_PASSWORD] = USERS.platformRecovery;
// Keycloak and the application share the host name and differ by port.
const IDENTITY_PORT = new URL(process.env.E2E_IDENTITY_URL ?? 'http://localhost:8180').port;
const RECOVERY_ADDRESS = 'dev-platform-recovery@example.com';
const MAILPIT = process.env.E2E_MAILPIT_URL ?? 'http://127.0.0.1:8025';
const RESET_LINK = /https?:\/\/[^\s"<>]+\/login-actions\/action-token\?[^\s"<>]+/u;
const RESET_SUBJECT = /password|mot de passe|réinitialis/iu;

async function clearMailbox(address: string) {
  await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`, {
    method: 'DELETE',
  });
}

async function openResetPage(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await page.getByRole('main').getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/realms\/divalhr-dev\/protocol\/openid-connect\/auth/u);
  await page.locator('a[href*="reset-credentials"]').click();
  await page.waitForURL(/\/login-actions\/reset-credentials/u);
}

async function requestReset(page: Page, username: string): Promise<string> {
  await page.locator('#username').fill(username);
  await page.locator('form [type="submit"]').first().click();
  const info = page.locator('#kc-info-message, [role="alert"], .pf-v5-c-alert').first();
  await expect(info).toBeVisible();
  return ((await info.textContent()) ?? '').replace(/\s+/gu, ' ').trim();
}

async function resetLink(page: Page): Promise<string> {
  await clearMailbox(RECOVERY_ADDRESS);
  await openResetPage(page);
  await requestReset(page, RECOVERY_USER);
  const link = RESET_LINK.exec(await mailTo(RECOVERY_ADDRESS, RESET_SUBJECT))?.[0];
  expect(link, 'the reset e-mail carries one action link').toBeDefined();
  return link ?? '';
}

async function setNewPassword(page: Page, link: string) {
  await openSecretLink(page, link);
  await page.locator('#password-new').waitFor();
  await typeSecret(page, '#password-new', RECOVERY_PASSWORD);
  await typeSecret(page, '#password-confirm', RECOVERY_PASSWORD);
  await page.locator('form [type="submit"]').first().click();
}

test.describe.serial('Launch gate: password recovery keeps MFA', { tag: '@identity' }, () => {
  test('the reset confirmation is identical for a known and an unknown address', async ({
    page,
  }) => {
    await openResetPage(page);
    const known = await requestReset(page, RECOVERY_USER);
    await openResetPage(page);
    const unknown = await requestReset(page, 'nobody.logprobe@example.test');
    expect(known).not.toBe('');
    expect(unknown).toBe(known);
    expect(known).not.toContain(RECOVERY_USER);
    expect(known).not.toContain(RECOVERY_ADDRESS);
  });

  test('a privileged user who resets the password still meets the second factor', async ({
    page,
  }) => {
    const link = await resetLink(page);
    let bearer: string | undefined;
    page.on('request', (request) => {
      const header = request.headers().authorization;
      if (header && request.url().startsWith(CORE_API)) bearer = header;
    });
    const appCallbacks: string[] = [];
    page.on('framenavigated', (frame) => {
      if (
        frame === page.mainFrame() &&
        new URL(frame.url()).pathname.startsWith('/auth/callback')
      ) {
        appCallbacks.push(frame.url().split('?')[0]);
      }
    });

    await setNewPassword(page, link);

    // The authenticator step must follow the new password, on the identity provider. Reaching the
    // application here would mean the reset skipped the second factor (the defect this gate found).
    await expect
      .poll(async () => {
        if (new URL(page.url()).port !== IDENTITY_PORT) return 'LEFT-IDENTITY-PROVIDER';
        return (await page.locator('#otp').count()) > 0 ? 'AUTHENTICATOR-STEP' : 'PENDING';
      })
      .toBe('AUTHENTICATOR-STEP');
    expect(appCallbacks).toEqual([]);
    expect(bearer).toBeUndefined();

    // With the current code the user is signed in: the factor is required, not blocking.
    await enterCode(page, RECOVERY_USER);
    await expect.poll(() => bearer).toBeDefined();
  });

  test('the reset link works once and the second use is refused with the expired-link page', async ({
    page,
  }) => {
    const link = await resetLink(page);
    await setNewPassword(page, link);
    await expect(page.locator('#otp')).toBeVisible();

    await page.context().clearCookies();
    await openSecretLink(page, link);
    await expect(page.locator('#password-new')).toHaveCount(0);
    await expect(page.locator('#kc-content, main').first()).toContainText(
      /expired|already been used|expiré|déjà été utilisé/iu,
    );
  });
});
