import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// LAUNCH-003 (Issue #242): the redesigned Keycloak authentication experience, against the real stack.
// Anonymous pages only; nothing is typed that would sign anyone in. It proves, in English and French
// at phone and desktop widths: no environment wording in the header, the browser title or the page;
// the Request access journey points at the existing evaluation intake and offers no self-registration;
// the recovery page has no unlabeled input; the page never scrolls sideways; and axe finds nothing
// (WCAG 2.2 A/AA plus best practice), including the recovery page's read-only username field.

test.describe.configure({ retries: 0 });

const LANGS = ['en', 'fr'] as const;
const WIDTHS = [320, 390, 1280];
const ENVIRONMENT_WORDING =
  /development only|test environment|synthetic|staging|sandbox|environnement de test|d\u00e9veloppement uniquement/iu;

async function openSignIn(page: Page, lang: (typeof LANGS)[number], width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/');
  await page
    .getByRole('button', { name: lang === 'fr' ? 'Français' : 'English', exact: true })
    .first()
    .click();
  await page
    .getByRole('main')
    .getByRole('button', { name: lang === 'fr' ? 'Se connecter' : 'Sign in' })
    .click();
  await page.waitForURL(/\/realms\/divalhr-dev\/protocol\/openid-connect\/auth/u);
}

async function expectClean(page: Page, where: string) {
  await expect(page, `${where}: the browser title names DivalHR`).toHaveTitle(/DivalHR/u);
  expect(await page.title(), `${where}: browser title`).not.toMatch(ENVIRONMENT_WORDING);
  const text = await page.locator('body').innerText();
  expect(text, `${where}: visible text`).not.toMatch(ENVIRONMENT_WORDING);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `${where}: no horizontal scrolling`).toBeLessThanOrEqual(0);
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
    `${where}: axe`,
  ).toEqual([]);
}

for (const lang of LANGS) {
  for (const width of WIDTHS) {
    test(`${lang} ${width}px: sign-in, recovery and Request access are branded, clean and accessible`, async ({
      page,
    }) => {
      await openSignIn(page, lang, width);
      await expectClean(page, `${lang} ${width}px sign-in`);

      // Request access: the existing evaluation intake, no registration link anywhere.
      const access = page.getByTestId('auth-request-access');
      await expect(access).toBeVisible();
      const cta = access.locator('#dv-request-access');
      await expect(cta).toBeVisible();
      await expect(cta).toHaveAttribute('href', /\/evaluation\?intent=evaluation$/u);
      await expect(page.locator('a[href*="/registrations"], a[href*="registration"]')).toHaveCount(
        0,
      );
      await expect(access).toContainText(lang === 'fr' ? /invit/iu : /invit/iu);
      await expect(access).toContainText(
        lang === 'fr' ? /pas d.inscription publique/iu : /no public sign-up/iu,
      );

      // Recovery: reachable, labelled, clean.
      await page.locator('a[href*="reset-credentials"]').click();
      await page.waitForURL(/\/login-actions\/reset-credentials/u);
      await expectClean(page, `${lang} ${width}px recovery`);
    });
  }
}

test('en 1280px: Request access opens the existing evaluation intake', async ({ page }) => {
  await openSignIn(page, 'en', 1280);
  await page.locator('#dv-request-access').click();
  await expect(page).toHaveURL(/\/evaluation\?intent=evaluation$/u);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Start a free evaluation');
});

test('the language switch keeps the page branded and changes the texts', async ({ page }) => {
  await openSignIn(page, 'en', 1280);
  // The option labels carry whitespace and the language name in its own tongue; pick by its link.
  const french = await page
    .getByTestId('auth-language')
    .locator('option[value*="kc_locale=fr"]')
    .getAttribute('value');
  expect(french).not.toBeNull();
  await page.getByTestId('auth-language').selectOption(french ?? '');
  await expect(page.locator('#dv-request-access')).toHaveText("Demander l'accès");
  await expect(page.locator('.dv-logo__word:visible').first()).toHaveText('DivalHR');
});
