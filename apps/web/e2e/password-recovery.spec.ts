import AxeBuilder from '@axe-core/playwright';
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
//   2. a privileged user who follows the reset e-mail link is NOT signed into the application
//      without the current authenticator code: Keycloak asks for the code (and the new password),
//      in whichever order its flow shows them, the application receives no authorization code and
//      no token until both are done, and the code page must have been shown before the app is
//      reached;
//   3. a completed reset consumes the link: a second use shows the expired-link page;
//   4. the pages that flow actually shows (the recovery authenticator-code page, with its read-only
//      username field, and the new-password page) pass axe WCAG 2.2 A/AA plus best practice and
//      carry no environment wording (LAUNCH-003 review).
//
// `dev-platform-recovery` exists only for this test (published development seed, platform-admin,
// own TOTP). The reset sets the same password again so the test can run twice against one stack.
// The password and the code are typed through the DOM (typeSecret) and the link is opened without
// showing it in a step.

const [RECOVERY_USER, RECOVERY_PASSWORD] = USERS.platformRecovery;
// Keycloak and the application share the host name and differ by port.
const IDENTITY_PORT = new URL(process.env.E2E_IDENTITY_URL ?? 'http://localhost:8180').port;
const RECOVERY_ADDRESS = 'dev-platform-recovery@example.com';
const MAILPIT = process.env.E2E_MAILPIT_URL ?? 'http://127.0.0.1:8025';
const RESET_LINK = /https?:\/\/[^\s"<>]+\/login-actions\/action-token\?[^\s"<>]+/u;
const RESET_SUBJECT = /password|mot de passe|réinitialis/iu;

/** Where the browser is, for a failure message: port, path, title and the first words. */
async function where(page: Page): Promise<string> {
  try {
    const text = (await page.locator('body').innerText()).replace(/\s+/gu, ' ').slice(0, 300);
    return `${new URL(page.url()).port}${new URL(page.url()).pathname} | ${await page.title()} | ${text}`;
  } catch {
    return 'page is navigating';
  }
}

type Screen = 'APP' | 'CODE' | 'PASSWORD';

/** Waits for the next recognizable screen; otherwise fails with a description of the page. */
async function nextScreen(page: Page, previous?: Screen): Promise<Screen> {
  let found: Screen | undefined;
  await expect
    .poll(
      async () => {
        let screen: Screen | undefined;
        if (new URL(page.url()).port !== IDENTITY_PORT) screen = 'APP';
        else if ((await page.locator('#password-new').count()) > 0) screen = 'PASSWORD';
        else if ((await page.locator('#otp').count()) > 0) screen = 'CODE';
        if (screen !== undefined && screen !== previous) {
          found = screen;
          return 'FOUND';
        }
        return await where(page);
      },
      { message: 'waiting for the next screen of the reset flow', timeout: 20_000 },
    )
    .toBe('FOUND');
  return found ?? 'APP';
}

/** Axe over the screen the flow is really showing, plus the labelled read-only username field. */
async function auditScreen(page: Page, label: string) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
    `${label}: axe`,
  ).toEqual([]);
  const attempted = page.locator('#kc-attempted-username');
  if ((await attempted.count()) > 0) {
    await expect(
      attempted,
      `${label}: the read-only username has an accessible name`,
    ).toHaveAccessibleName(/\S/u);
  }
  expect(await page.title(), `${label}: browser title`).not.toMatch(
    /development|test environment|synthetic|staging|sandbox/iu,
  );
  expect(await page.locator('body').innerText(), `${label}: visible text`).not.toMatch(
    /development only|test environment|synthetic data|staging|sandbox/iu,
  );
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

/**
 * Follows a reset link through the real flow: the authenticator code and the new password, in
 * whichever order Keycloak shows them, until the application is reached. Until both are done the
 * application must have received no authorization code and no token.
 */
async function walkReset(page: Page, link: string, { audit = false } = {}) {
  let bearer: string | undefined;
  page.on('request', (request) => {
    const header = request.headers().authorization;
    if (header && request.url().startsWith(CORE_API)) bearer = header;
  });
  const appCallbacks: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame() && new URL(frame.url()).pathname.startsWith('/auth/callback')) {
      appCallbacks.push(frame.url().split('?')[0]);
    }
  });

  await openSecretLink(page, link);
  let sawCode = false;
  let sawPassword = false;
  let screen = await nextScreen(page);
  for (let step = 0; step < 4 && screen !== 'APP'; step++) {
    expect(appCallbacks).toEqual([]);
    expect(bearer).toBeUndefined();
    if (audit) await auditScreen(page, `reset flow, ${screen} screen`);
    if (screen === 'CODE') {
      sawCode = true;
      if ((await page.locator('#username').count()) > 0) {
        await page.locator('#username').fill(RECOVERY_USER);
      }
      await typeCode(
        page,
        '#otp',
        await freshCode(page, RECOVERY_USER, TOTP_SEEDS[RECOVERY_USER] ?? ''),
      );
    } else {
      sawPassword = true;
      await typeSecret(page, '#password-new', RECOVERY_PASSWORD);
      await typeSecret(page, '#password-confirm', RECOVERY_PASSWORD);
    }
    const shown = screen;
    const submit = page.locator('#kc-login');
    await (
      (await submit.count()) > 0 ? submit : page.locator('form [type="submit"]').first()
    ).click();
    screen = await nextScreen(page, shown);
  }
  return { screen, sawCode, sawPassword, bearer: () => bearer };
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

  test('a privileged user who follows the reset link still has to enter the current code', async ({
    page,
  }) => {
    const walk = await walkReset(page, await resetLink(page), { audit: true });
    // Reaching the application without the code page would mean the reset skipped the factor.
    expect(walk.screen).toBe('APP');
    expect(
      walk.sawCode,
      'the authenticator code was requested before the application was reached',
    ).toBe(true);
    expect(walk.sawPassword, 'the new password was requested').toBe(true);
    await expect.poll(() => walk.bearer()).toBeDefined();
  });

  test('a completed reset consumes the link: the second use shows the expired-link page', async ({
    page,
  }) => {
    const link = await resetLink(page);
    expect((await walkReset(page, link)).screen).toBe('APP');

    await page.context().clearCookies();
    await openSecretLink(page, link);
    await expect(page.locator('#otp, #password-new')).toHaveCount(0);
    await expect(page.locator('#kc-content, main').first()).toContainText(
      /expired|already been used|expiré|déjà été utilisé/iu,
    );
  });
});
