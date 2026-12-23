import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// LAUNCH-003 follow-up (Issue #249, required before production launch): the Keycloak sign-in and
// forgot-password pages keep a readable brand header and pass axe's colour-contrast rule, in
// English and French, at 320 and 1280 px. The first review found white header text on #f6f5fb
// (about 1.1:1) that no overflow check could see. Anonymous pages, nothing is typed or submitted.
//
// Two checks per page: axe's `color-contrast` rule on the whole page (no element excluded and no
// rule disabled), and the computed colours of the brand header against the page background, so the
// header cannot regress even where axe reports the element as "incomplete".

test.describe.configure({ retries: 0 });

type Lang = 'en' | 'fr';

function luminance([r, g, b]: number[]): number {
  const lin = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function ratio(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

async function expectReadable(page: Page, where: string) {
  // The wordmark is shown once: on the navy brand panel from 961 px, in the top bar below that.
  const header = page.locator('.dv-logo__word:visible').first();
  await expect(header, `${where}: the brand wordmark is shown`).toBeVisible();
  expect(((await header.textContent()) ?? '').trim(), `${where}: the wordmark has text`).not.toBe(
    '',
  );
  const colours = await page.evaluate(() => {
    const parse = (value: string) => (value.match(/\d+(\.\d+)?/gu) ?? []).slice(0, 3).map(Number);
    const text = document.querySelector('.dv-logo__word:not([hidden])') as Element;
    const wide = window.innerWidth > 960;
    const hex = getComputedStyle(document.documentElement).getPropertyValue('--dv-navy').trim();
    const navy = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    const visible = Array.from(document.querySelectorAll('.dv-logo__word')).find(
      (el) => (el as HTMLElement).offsetParent !== null,
    ) as Element;
    return {
      text: parse(getComputedStyle(visible ?? text).color),
      surface: wide ? navy : parse(getComputedStyle(document.body).backgroundColor),
    };
  });
  expect(
    ratio(colours.text, colours.surface),
    `${where}: brand wordmark ${colours.text.join(',')} on ${colours.surface.join(',')}`,
  ).toBeGreaterThanOrEqual(4.5);

  const results = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
    `${where}: axe colour-contrast`,
  ).toEqual([]);
}

for (const lang of ['en', 'fr'] as const satisfies readonly Lang[]) {
  for (const width of [320, 1280]) {
    test(`${lang} ${width}px: sign-in and forgot-password keep a readable brand header`, async ({
      page,
    }) => {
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
      await expectReadable(page, `${lang} ${width}px sign-in`);

      await page.locator('a[href*="reset-credentials"]').click();
      await page.waitForURL(/\/login-actions\/reset-credentials/u);
      await expectReadable(page, `${lang} ${width}px forgot-password`);
    });
  }
}
