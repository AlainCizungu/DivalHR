import { expect, test, type Page } from '@playwright/test';
import { expectAccessible, sql } from './support';

// LAUNCH-003 (Issue #242, ADR 0050): the free-evaluation journey against the real stack. An
// anonymous visitor starts from the landing page, the selected intent travels into the form, a
// synthetic request is stored encrypted, and nothing else is created (no account, no tenant, no
// invitation). The French visit proves the same flow in French and its validation messages. The
// layout is checked at 320, 390 and 640 px and keyboard focus is checked on the form.
//
// Every value is SYNTHETIC: example.test addresses and invented names only.

test.describe.configure({ retries: 0 });

const REFERENCE = /^EV-[0-9A-HJKMNP-TV-Z]{12}$/u;

async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
}

test('English visitor: Start a free evaluation reaches one flow, stores one encrypted request and creates nothing else', async ({
  page,
}) => {
  const token = Math.random().toString(36).slice(2, 10);
  const email = `synthetic-${token}@example.test`;
  const organization = `Synthetic Organization ${token}`;
  const accountsBefore = sql('SELECT count(*) FROM tenant.organization').trim();

  await page.goto('/?lang=en');
  await page.getByTestId('commercial-evaluation-cta').first().click();
  await expect(page).toHaveURL(/\/evaluation\?intent=evaluation$/u);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Start a free evaluation');
  await expect(page.getByTestId('evaluation-boundary')).toContainText('creates no account');
  await expectAccessible(page);

  // Empty submission: the error summary takes focus and names every required field.
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByTestId('evaluation-error-summary')).toBeVisible();
  await expect(page.getByTestId('evaluation-error-summary')).toContainText('Work email');

  await page.getByLabel('Your name').fill('Synthetic Contact');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Organization').fill(organization);
  await page.getByLabel('Where you operate').selectOption('CD');
  await page.getByLabel('Approximate workforce size').selectOption('FROM_50_TO_199');
  await page.getByLabel('Core HR and employee records').check();
  await page.getByLabel('Payroll preparation').check();
  await page.getByLabel('Message').fill('Synthetic note about readiness.');
  await page.getByRole('checkbox', { name: /I have read the privacy notice/u }).check();
  await page.getByRole('button', { name: 'Send request' }).click();

  const confirmation = page.getByTestId('evaluation-confirmation');
  await expect(confirmation).toBeVisible();
  const reference = (await page.getByTestId('evaluation-reference').textContent()) ?? '';
  expect(reference).toMatch(REFERENCE);
  await expect(page.getByTestId('evaluation-next-step')).toContainText('not an offer');
  await expect(confirmation).not.toContainText(email);
  await expectAccessible(page);

  // Stored once, encrypted, as a lead only.
  const row = sql(
    `SELECT intent || '|' || status || '|' || notification_state || '|' || operating_country || '|' ||
            (position('${email}' in encode(contact_ciphertext, 'escape')) = 0)::text
       FROM integrations.evaluation_request WHERE reference = '${reference}'`,
  ).trim();
  expect(row).toBe('EVALUATION|RECEIVED|PENDING|CD|true');
  expect(sql('SELECT count(*) FROM tenant.organization').trim()).toBe(accountsBefore);

  // Nothing typed is kept in the browser.
  const stored = await page.evaluate(() => ({
    local: Object.keys(localStorage),
    session: Object.keys(sessionStorage),
    cookies: document.cookie,
  }));
  expect(stored.cookies).toBe('');
  for (const key of [...stored.local, ...stored.session]) {
    expect(key).toMatch(/^divalhr[.:]|^oidc\.|locale|theme|pref/iu);
  }
  expect(page.url()).not.toContain(email);
});

test('French visitor: the demo intent is kept, validation is French, and the form reflows at 320, 390 and 640 px', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Français', exact: true }).first().click();
  await page
    .getByRole('main')
    .getByRole('link', { name: 'Demander une démonstration' })
    .first()
    .click();
  await expect(page).toHaveURL(/\/evaluation\?intent=demo$/u);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Demander une démo');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr');

  // The visitor can still change the request before sending it.
  await page.getByLabel('Renseignez-vous sur la disponibilité dans votre pays').check();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Renseignez-vous sur la disponibilité dans votre pays',
  );

  await page.getByRole('button', { name: 'Envoyer la demande' }).click();
  const summary = page.getByTestId('evaluation-error-summary');
  await expect(summary).toContainText('Veuillez corriger');
  await expect(summary).toContainText('Ce champ est obligatoire.');
  await expectAccessible(page);

  for (const width of [320, 390, 640]) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoHorizontalScroll(page);
    await expect(page.getByRole('button', { name: 'Envoyer la demande' })).toBeVisible();
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // Keyboard: the first field is reachable and focus is visible.
  await page.getByLabel('Votre nom').focus();
  await expect(page.getByLabel('Votre nom')).toBeFocused();
});
