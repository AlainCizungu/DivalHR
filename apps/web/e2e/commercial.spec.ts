import { expect, test, type Page } from '@playwright/test';
import { expectAccessible } from './support';

/**
 * LAUNCH-004 / LAUNCH-004B (Issues #228, #240): exactly two browser journeys for the public page.
 *  1. An English prospective employer: no status or environment language, the sections, a real
 *     product screenshot, the team image with the early-access invitation, the payroll limitation,
 *     the demo and free-evaluation calls to action (links into the request flow; the page itself stores nothing), the footer,
 *     keyboard use, accessibility and reflow.
 *  2. A French prospective partner: salary advances and the partner network with the lending
 *     disclaimer, the partner application and back without losing the language, accessibility and
 *     reflow.
 */

const SECTION_IDS = ['product', 'solutions', 'payroll', 'services', 'partners', 'security'];

async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  const culprits =
    overflow > 0
      ? await page.evaluate(() =>
          Array.from(document.querySelectorAll('body *'))
            .filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth)
            .slice(0, 5)
            .map(
              (el) =>
                `${el.tagName.toLowerCase()}.${(el.getAttribute('class') ?? '').slice(0, 60)}`,
            ),
        )
      : [];
  expect(
    overflow,
    `horizontal overflow; first offenders: ${culprits.join(' | ')}`,
  ).toBeLessThanOrEqual(0);
}

/** WCAG 1.4.12: the text-spacing overrides must not cut off or overlap content. */
async function expectTextSpacingSafe(page: Page) {
  await page.evaluate(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(
      '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }',
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
  await expectNoHorizontalScroll(page);
}

/** A2 (Issue #242): the number of visual rows the header items occupy (1 = one row). */
async function headerRows(page: Page) {
  return page.locator('.commercial-header__row').evaluate((element) => {
    const tops = new Set(
      Array.from(element.children)
        .filter((child) => child.getBoundingClientRect().width > 0)
        .map((child) =>
          Math.round(
            (child.getBoundingClientRect().top + child.getBoundingClientRect().height / 2) / 12,
          ),
        ),
    );
    return tops.size;
  });
}

/** A1 (Issue #242): cumulative layout shift of one anonymous load under a slow network and CPU. */
async function measureCls(page: Page) {
  const client = await page.context().newCDPSession(page);
  await client.send('Network.enable');
  await client.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 150,
    downloadThroughput: (1.6 * 1024 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
  });
  await client.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.addInitScript(() => {
    const state = { total: 0 };
    (window as unknown as { __cls: typeof state }).__cls = state;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean };
        if (!shift.hadRecentInput) state.total += shift.value;
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.goto('/', { waitUntil: 'load' });
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(2500);
  return page.evaluate(() => (window as unknown as { __cls: { total: number } }).__cls.total);
}

async function expectReflow(page: Page) {
  for (const width of [320, 390, 640]) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoHorizontalScroll(page);
  }
}

/** Every image in the viewport region loads: lazy images are scrolled into view first. */
async function expectImagesLoaded(page: Page, scope: string) {
  const images = page.locator(`${scope} img`);
  const count = await images.count();
  expect(count).toBeGreaterThan(0);
  for (const image of await images.all()) {
    await image.scrollIntoViewIfNeeded();
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
      .toBeGreaterThan(0);
  }
}

const INTERNAL_LANGUAGE =
  /pilot|pilote|bêta|\bbeta\b|preview|aperçu|coming soon|bientôt disponible|roadmap|test environment|environnement de test|PILOT_AVAILABLE|CONFIGURATION_REQUIRED|PARTNER_REQUIRED|PLANNED/iu;

test('English prospective employer: clean positioning, real product, team image, payroll limits, demo request', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const requests: string[] = [];
  page.on('request', (request) =>
    requests.push(`${request.method()} ${new URL(request.url()).pathname}`),
  );

  await page.goto('/');
  await page.getByRole('button', { name: 'English', exact: true }).first().click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Run your people operations with clarity—from employee records to payroll preparation.',
  );
  await expect(page).toHaveTitle(/DivalHR/u);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');

  // No status, environment or pilot language reaches an anonymous visitor.
  await expect(page.locator('body')).not.toContainText(INTERNAL_LANGUAGE);
  await expect(page.getByTestId('environment-badge')).toHaveCount(0);
  await expect(page.getByTestId('commercial-pilot-badge')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(
    /generally available|production-certified/iu,
  );

  // The demo call to action sits on the single desktop header row, beside the language switcher and Sign in.
  const row = page.locator('.commercial-header__row');
  await expect(row.getByRole('link', { name: 'Request a demo' })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Sign in' })).toBeVisible();
  expect(await headerRows(page), 'header items share one row').toBeLessThanOrEqual(1);
  await expect(
    page.getByRole('main').getByRole('link', { name: 'Request a demo' }).first(),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Explore the platform' })).toHaveAttribute(
    'href',
    '#product',
  );

  // Keyboard: the skip link comes first, focus is visible, and every section is reachable from the navigation.
  // A fresh load puts the keyboard starting point at the top of the document; the language is kept.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
  const outline = await page.evaluate(() => {
    const style = getComputedStyle(document.activeElement as Element);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  });
  expect(outline.style).not.toBe('none');
  expect(outline.width).toBeGreaterThanOrEqual(2);

  const nav = page.getByRole('navigation', { name: 'Page sections' }).first();
  await expect(nav.getByRole('link')).toHaveText([
    'Product',
    'Solutions',
    'Payroll',
    'Employee services',
    'Partners',
    'Security',
  ]);
  for (const id of SECTION_IDS) {
    await nav.locator(`a[href="/#${id}"]`).click();
    await expect(page.locator(`#${id}`)).toBeInViewport();
  }

  // A real product screenshot, loaded from the application's own origin, with meaningful alternative text.
  const gallery = page.getByTestId('commercial-gallery');
  await expect(gallery).toBeVisible();
  await expectImagesLoaded(page, '[data-testid="commercial-gallery"]');
  for (const image of await gallery.locator('img').all()) {
    expect((await image.getAttribute('alt'))?.length ?? 0).toBeGreaterThan(20);
  }
  const firstShot = gallery.locator('img').first();
  await expect(firstShot).toHaveAttribute('src', /^\/commercial\//u);

  // The human story: the approved team image, then the early-access invitation directly beneath it.
  const story = page.getByTestId('commercial-story');
  await story.scrollIntoViewIfNeeded();
  await expectImagesLoaded(page, '[data-testid="commercial-team-image"]');
  const team = story.getByTestId('commercial-team-image').locator('img');
  await expect(team).toHaveAttribute('alt', /diverse team of African professionals/u);
  const invite = story.getByTestId('commercial-invite');
  await expect(invite).toContainText('Be among the first organizations to experience DivalHR.');
  const [imageBox, inviteBox] = await Promise.all([team.boundingBox(), invite.boundingBox()]);
  expect(inviteBox?.y ?? 0).toBeGreaterThanOrEqual(
    (imageBox?.y ?? 0) + (imageBox?.height ?? 0) - 1,
  );

  // Payroll: strong but exact; the limitation is stated and statuses use customer labels.
  await page.locator('#payroll').scrollIntoViewIfNeeded();
  const payroll = page.getByTestId('commercial-payroll');
  await expect(payroll.getByTestId('commercial-payroll-disclosure')).toHaveText(
    'Payment execution, statutory configuration and external accounting connections require customer-specific review and approved providers. DivalHR does not mark employees paid merely because a file was generated.',
  );
  await expect(payroll).not.toContainText(/pays every|fully compliant|instant/iu);

  // Request a demo and Start a free evaluation open the one request flow with their intent (LAUNCH-003).
  // The landing page itself has no form, no field and sends no request carrying prospect data.
  const demo = page.getByRole('link', { name: 'Request a demo' }).first();
  await expect(demo).toHaveAttribute('href', '/evaluation?intent=demo');
  await expect(page.getByTestId('commercial-evaluation-cta').first()).toHaveAttribute(
    'href',
    '/evaluation?intent=evaluation',
  );
  await expect(page.locator('main form, main input, main textarea')).toHaveCount(0);
  expect(requests.filter((request) => !request.startsWith('GET '))).toEqual([]);
  expect(requests.some((request) => request.includes('/api/'))).toBe(false);
  const stored = await page.evaluate(() => ({
    local: Object.keys(localStorage),
    session: Object.keys(sessionStorage),
    cookies: document.cookie,
  }));
  expect(stored.cookies).toBe('');
  for (const key of [...stored.local, ...stored.session]) {
    expect(key).toMatch(/^divalhr[.:]|^oidc\.|locale|theme|pref/iu);
  }

  // At a 1280 px laptop width the header keeps Sign in (the demo call to action moves into the menu).
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(
    page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });

  // The footer: legal pages, no dead link, no social row until a profile is verified.
  const footer = page.getByRole('contentinfo');
  await footer.scrollIntoViewIfNeeded();
  for (const name of ['Privacy', 'Terms', 'Accessibility', 'Partner application', 'Contact']) {
    await expect(footer.getByRole('link', { name, exact: true })).toBeVisible();
  }
  await expect(footer.getByRole('button', { name: 'Back to top' })).toBeVisible();
  for (const link of await footer.locator('a[target="_blank"]').all()) {
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(link).toHaveAttribute('href', /^https:\/\//u);
  }

  // Accessibility and reflow.
  await page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  await expectAccessible(page);
  await expectTextSpacingSafe(page);
  await expectReflow(page);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.getByTestId('commercial-menu')).toBeVisible();
  await expectAccessible(page);
});

test('French prospective partner: approved-partner wording, the application, the language kept, reduced motion', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Français', exact: true }).first().click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Gérez vos opérations RH avec clarté — des dossiers employés à la préparation de la paie.',
  );
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
  await expect(page.locator('body')).not.toContainText(INTERNAL_LANGUAGE);
  // A2 (Issue #242): the full French navigation, the demo link, the switcher and Sign in share one row.
  expect(await headerRows(page), 'the French header is one row at 1440 px').toBe(1);
  await expect(
    page
      .locator('.commercial-header__row')
      .getByRole('link', { name: 'Demander une démonstration' }),
  ).toBeVisible();
  await expect(
    page.locator('.commercial-header__row').getByRole('button', { name: 'Se connecter' }),
  ).toBeVisible();

  // Salary advances: partner required, never lending by DivalHR.
  await page.locator('#services').scrollIntoViewIfNeeded();
  const wellness = page.getByTestId('commercial-wellness');
  await expect(wellness).toContainText('partenaire approuvé');
  await expect(page.getByTestId('commercial-lending-disclosure')).toHaveText(
    'Disponible uniquement par l’intermédiaire de partenaires approuvés et après activation pour le client. DivalHR ne prend pas lui-même de décision de crédit, n’accorde pas de prêt, n’émet pas d’assurance et ne garantit aucune approbation.',
  );
  await expect(wellness).toContainText('DivalHR n’est pas le prêteur.');
  await expect(wellness).not.toContainText(/instantan|approbation garantie|prêt garanti/iu);

  // Partner network: the path, the disclaimer, and the integration groups with partner-dependent brands.
  await page.locator('#partners').scrollIntoViewIfNeeded();
  const partners = page.getByTestId('commercial-partners');
  await expect(partners.locator('ol.commercial-path li')).toHaveCount(7);
  await expect(page.getByTestId('commercial-partner-disclaimer')).toHaveText(
    'Une candidature ou une approbation ne crée ni connexion technique, ni caution commerciale, ni droit d’accès aux données des employés.',
  );
  await expect(partners).not.toContainText(/connecté à|connected to/iu);

  // The partner application, then back to the page without losing the language.
  await page.getByTestId('commercial-partner-cta').click();
  await expect(page).toHaveURL(/\/partners\/apply$/u);
  await expect(page.getByTestId('partner-apply-page')).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Gérez vos opérations RH avec clarté — des dossiers employés à la préparation de la paie.',
  );
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
  await page.goto('/legal/accessibility');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.getByRole('link', { name: 'Retour à la page d’accueil' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Gérez vos opérations RH avec clarté — des dossiers employés à la préparation de la paie.',
  );

  // Accessibility and reflow.
  await expectAccessible(page);
  await expectTextSpacingSafe(page);
  await expectReflow(page);
});

test('anonymous page: layout shift stays under 0.10 on desktop and mobile while loading slowly (A1)', async ({
  browser,
}) => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const cls = await measureCls(page);
    expect(cls, `${viewport.width} px`).toBeLessThanOrEqual(0.1);
    await context.close();
  }
});
