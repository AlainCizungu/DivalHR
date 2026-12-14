import { expect, test, type Page } from '@playwright/test';
import {
  CORE_API,
  TOTP_SEEDS,
  USERS,
  freshCode,
  mailTo,
  openSecretLink,
  typeCode,
  typeSecret,
} from './support';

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

/** Where the browser is, for a failure message: path, title and the first words (no secrets here). */
async function where(page: Page): Promise<string> {
  try {
    const text = (await page.locator('body').innerText()).replace(/\s+/gu, ' ').slice(0, 300);
    return `${new URL(page.url()).port}${new URL(page.url()).pathname} | ${await page.title()} | ${text}`;
  } catch {
    return 'page is navigating';
  }
}

/** Waits for a locator and, when it never shows, fails with a description of the page instead. */
async function appears(page: Page, name: string, selector: string) {
  await expect
    .poll(async () => ((await page.locator(selector).count()) > 0 ? 'FOUND' : await where(page)), {
      message: `waiting for ${name}`,
      timeout: 20_000,
    })
    .toBe('FOUND');
}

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
  await appears(page, 'the new-password form', '#password-new');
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
    await appears(page, 'the authenticator step', '#otp');
    expect(new URL(page.url()).port).toBe(IDENTITY_PORT);
    expect(appCallbacks).toEqual([]);
    expect(bearer).toBeUndefined();

    // With the current code the user is signed in: the factor is required, not blocking.
    const seed = TOTP_SEEDS[RECOVERY_USER] ?? '';
    await typeCode(page, '#otp', await freshCode(page, RECOVERY_USER, seed));
    await appears(page, 'the submit button', '#kc-login');
    await page.locator('#kc-login').click();
    await expect
      .poll(async () => (new URL(page.url()).port === IDENTITY_PORT ? await where(page) : 'APP'), {
        message: 'waiting for the application after the code',
        timeout: 20_000,
      })
      .toBe('APP');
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
