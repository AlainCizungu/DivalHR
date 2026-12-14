import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * LAUNCH-003 follow-up evidence: the anonymous journey (commercial page, free-evaluation form,
 * sign-in, forgot-password and the invalid-invitation page) in English and French at 320, 390, 640,
 * 1280 and 1440 px, plus 200% zoom (a 640 px viewport at device scale 2) and 400% zoom (320 px at
 * scale 4 is the 1280 px reflow case). Every page is also asserted to have no horizontal overflow.
 * Runs only with EVIDENCE=1 and writes outside the working tree (default
 * .git/divalhr-verify/evidence-launch-003), so nothing is committed; CI uploads the folder as a
 * build artifact. The pages are anonymous and hold no seed data, credential or one-time code.
 */
test.skip(!process.env.EVIDENCE, 'evidence screenshots run only with EVIDENCE=1');

const OUT =
  process.env.EVIDENCE_DIR ??
  fileURLToPath(new URL('../../../../.git/divalhr-verify/evidence-launch-003/', import.meta.url));

const WIDTHS = [320, 390, 640, 1280, 1440] as const;
const ZOOMS = [
  { name: 'zoom-200', width: 640, height: 512, scale: 2 },
  { name: 'zoom-400', width: 320, height: 256, scale: 4 },
] as const;

type Lang = 'en' | 'fr';

async function language(page: Page, lang: Lang) {
  await page
    .getByRole('button', { name: lang === 'fr' ? 'Français' : 'English', exact: true })
    .first()
    .click();
}

async function capture(page: Page, name: string) {
  mkdirSync(OUT, { recursive: true });
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true, animations: 'disabled' });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `${name}: horizontal overflow`).toBeLessThanOrEqual(1);
}

async function journey(page: Page, lang: Lang, tag: string) {
  await page.goto('/');
  await language(page, lang);
  await capture(page, `${tag}-${lang}-01-commercial`);

  await page.goto('/evaluation?intent=evaluation');
  await language(page, lang);
  await capture(page, `${tag}-${lang}-02-evaluation`);
  await page
    .getByRole('button', { name: lang === 'fr' ? 'Envoyer la demande' : 'Send request' })
    .click();
  await expect(page.getByTestId('evaluation-error-summary')).toBeVisible();
  await capture(page, `${tag}-${lang}-03-evaluation-errors`);

  await page.goto('/invitation');
  await language(page, lang);
  await capture(page, `${tag}-${lang}-04-invitation-invalid`);

  await page.goto('/');
  await language(page, lang);
  await page
    .getByRole('main')
    .getByRole('button', { name: lang === 'fr' ? 'Se connecter' : 'Sign in' })
    .click();
  await page.waitForURL(/\/realms\/divalhr-dev\/protocol\/openid-connect\/auth/u);
  await capture(page, `${tag}-${lang}-05-sign-in`);
  await page.locator('a[href*="reset-credentials"]').click();
  await page.waitForURL(/\/login-actions\/reset-credentials/u);
  await capture(page, `${tag}-${lang}-06-forgot-password`);
}

for (const width of WIDTHS) {
  for (const lang of ['en', 'fr'] as const) {
    test(`${lang} ${width}px`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      await journey(page, lang, `w${String(width).padStart(4, '0')}`);
    });
  }
}

for (const zoom of ZOOMS) {
  test(`${zoom.name} (${zoom.width}px at scale ${zoom.scale})`, async ({ browser }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      viewport: { width: zoom.width, height: zoom.height },
      deviceScaleFactor: zoom.scale,
      serviceWorkers: 'block',
    });
    try {
      const page = await context.newPage();
      for (const lang of ['en', 'fr'] as const) await journey(page, lang, zoom.name);
    } finally {
      await context.close();
    }
  });
}
