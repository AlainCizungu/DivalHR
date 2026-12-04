import { resources } from '@divalhr/localization';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderApp } from '../../test/renderApp';
import forbidden from './forbidden-claims.json';
import source from './launch-truth.json';
import { applyPageMeta, structuredData } from './metadata';
import { isPublicCapability } from './truth';

/**
 * LAUNCH-004 (Issue #228): component and route tests of the commercial page, in both languages.
 * The truth rules themselves (statuses, evidence, gaps, Markdown) are enforced by
 * scripts/ops/commercial-truth.test.mjs; here the rendered page must agree with that source.
 */
const CAPABILITY_IDS = new Set(source.capabilities.map((capability) => capability.id));
const CLAIMS = forbidden.claims.map((pattern) => new RegExp(pattern, forbidden.flags));
const SYNTHETIC = new RegExp(forbidden.syntheticInternals, forbidden.flags);
/** LAUNCH-004B (Issue #240): nothing of this may reach an anonymous visitor, in either language. */
const INTERNAL_LANGUAGE =
  /pilot|pilote|bêta|\bbeta\b|preview|aperçu|coming soon|bientôt disponible|roadmap|feuille de route|test environment|environnement de test|PILOT_AVAILABLE|CONFIGURATION_REQUIRED|PARTNER_REQUIRED|(?<![A-Za-zÀ-ÿ])PLANNED|backlog|acceptance|critères d’acceptation|release/iu;

const NAV = {
  en: ['Product', 'Solutions', 'Payroll', 'Employee services', 'Partners', 'Security'],
  fr: ['Produit', 'Solutions', 'Paie', 'Services aux employés', 'Partenaires', 'Sécurité'],
} as const;

async function renderPage(locale: 'en' | 'fr') {
  const view = await renderApp('/', locale);
  await screen.findByTestId('commercial-story');
  return view;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(['en', 'fr'] as const)('commercial page (%s)', (locale) => {
  const c = resources[locale].common.commercial;

  it('shows the headline and the two hero calls to action, with no status or environment language', async () => {
    const { container } = await renderPage(locale);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(c.hero.title);
    const main = screen.getByRole('main');
    expect(within(main).getAllByRole('link', { name: c.cta.demo }).length).toBeGreaterThan(0);
    const explore = within(main).getByRole('link', { name: c.cta.explore });
    expect(explore).toHaveAttribute('href', '#product');
    expect(container.querySelector('[data-testid="commercial-pilot-badge"]')).toBeNull();
    expect(container.querySelector('[data-capability-badge], [data-status]')).toBeNull();
    expect(document.documentElement.lang).toBe(locale);
  });

  it('carries no pilot, beta, preview, roadmap, test-environment or status wording anywhere a visitor can read it', async () => {
    const { container } = await renderPage(locale);
    expect(container.textContent).not.toMatch(INTERNAL_LANGUAGE);
    for (const node of container.querySelectorAll('[aria-label], [alt], [title]')) {
      const names = [
        node.getAttribute('aria-label'),
        node.getAttribute('alt'),
        node.getAttribute('title'),
      ].join(' ');
      expect(names).not.toMatch(INTERNAL_LANGUAGE);
    }
    for (const text of [
      c.meta.title,
      c.meta.description,
      c.meta.ogTitle,
      c.meta.ogDescription,
      c.meta.ogImageAlt,
    ])
      expect(text).not.toMatch(INTERNAL_LANGUAGE);
  });

  it('has one desktop header row with the demo call to action, the language switcher and sign-in, and a working mobile menu', async () => {
    await renderPage(locale);
    const header = document.querySelector('header') as HTMLElement;
    const nav = within(header).getAllByRole('navigation', { name: c.nav.label })[0] as HTMLElement;
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual([...NAV[locale]]);
    for (const link of within(nav).getAllByRole('link')) {
      expect(link.getAttribute('href')).toMatch(
        /^\/#(product|solutions|payroll|services|partners|security)$/u,
      );
    }
    const row = header.querySelector('.commercial-header__row') as HTMLElement;
    const demo = within(row).getByRole<HTMLAnchorElement>('link', { name: c.cta.demo });
    expect(demo.getAttribute('href')).toBe('/evaluation?intent=demo');
    expect(within(row).getByRole('button', { name: c.nav.signIn })).toBeInTheDocument();
    expect(
      within(row).getByRole('button', { name: locale === 'fr' ? 'Français' : 'English' }),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    const toggle = within(header).getByRole('button', { name: c.nav.menu });
    const menu = screen.getByTestId('commercial-menu');
    expect(menu).toHaveAttribute('hidden');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(menu).not.toHaveAttribute('hidden');
    await user.keyboard('{Escape}');
    expect(menu).toHaveAttribute('hidden');
    expect(toggle).toHaveFocus();
  });

  it('offers the free evaluation in the hero and at the final call to action, beside Request a demo, into one flow', async () => {
    await renderPage(locale);
    const main = screen.getByRole('main');
    const evaluation = within(main).getAllByRole<HTMLAnchorElement>('link', {
      name: c.cta.evaluation,
    });
    expect(evaluation).toHaveLength(2);
    for (const link of evaluation)
      expect(link.getAttribute('href')).toBe('/evaluation?intent=evaluation');
    const hero = document.querySelector('.commercial-hero') as HTMLElement;
    expect(within(hero).getByRole('link', { name: c.cta.evaluation })).toBeInTheDocument();
    expect(within(hero).getByRole('link', { name: c.cta.demo })).toBeInTheDocument();
    const final = screen
      .getByRole('heading', { level: 2, name: c.finalCta.title })
      .closest('section') as HTMLElement;
    expect(within(final).getByRole('link', { name: c.cta.evaluation })).toBeInTheDocument();
    expect(within(final).getByRole('link', { name: c.cta.demo })).toBeInTheDocument();
  });

  it('shows honest country availability: guided onboarding, payroll not yet available, and an availability request for every other country', async () => {
    await renderPage(locale);
    const section = screen.getByTestId('commercial-coverage');
    expect(within(section).getByRole('heading', { level: 2 })).toHaveTextContent(c.coverage.title);
    const cards = section.querySelectorAll('[data-country]');
    expect([...cards].map((card) => card.getAttribute('data-country'))).toEqual(['CD', 'other']);
    const drc = section.querySelector('[data-country="CD"]') as HTMLElement;
    expect(drc.dataset.coreHr).toBe('CONTROLLED_ONBOARDING');
    expect(drc.dataset.payroll).toBe('NOT_YET_AVAILABLE');
    expect(drc.textContent).toContain(c.coverage.payrollCore);
    const ask = within(section).getByRole<HTMLAnchorElement>('link', { name: c.cta.availability });
    expect(ask.getAttribute('href')).toBe('/evaluation?intent=availability');
    expect(within(section).getByTestId('commercial-coverage-disclosure')).toHaveTextContent(
      c.coverage.disclosure,
    );
    for (const claim of CLAIMS) expect(section.textContent).not.toMatch(claim);
  });

  it('maps every public claim to a truth record and never renders a planned-only capability', async () => {
    const { container } = await renderPage(locale);
    const placed = new Set(
      [...container.querySelectorAll<HTMLElement>('[data-capability]')].map(
        (node) => node.dataset.capability as string,
      ),
    );
    expect(placed.size).toBeGreaterThan(20);
    for (const id of placed) {
      expect(CAPABILITY_IDS.has(id), `unknown capability ${id}`).toBe(true);
      expect(isPublicCapability(id), `${id} is not public`).toBe(true);
    }
  });

  it('shows the seven platform cards, each with an outcome and a link to its section', async () => {
    const { container } = await renderPage(locale);
    const pillars = container.querySelectorAll<HTMLElement>('[data-pillar]');
    expect(pillars).toHaveLength(7);
    for (const pillar of pillars) {
      expect(within(pillar).getByRole('heading', { level: 3 })).toBeInTheDocument();
      expect(within(pillar).getAllByRole('listitem').length).toBeGreaterThanOrEqual(2);
      const target = within(pillar).getByRole('link').getAttribute('href') as string;
      expect(container.querySelector(target)).not.toBeNull();
    }
  });

  it('shows the trust strip without a certification claim', async () => {
    await renderPage(locale);
    const strip = screen.getByRole('region', { name: c.trust.label });
    expect(within(strip).getAllByRole('listitem')).toHaveLength(5);
    for (const key of ['languages', 'access', 'mfa', 'traceable', 'selfService'] as const)
      expect(strip).toHaveTextContent(c.trust[key]);
    expect(strip.textContent).not.toMatch(/certif|ISO|SOC|conforme|compliant/iu);
  });

  it('shows the founder-approved team image with bilingual alt text, responsive formats and the early-access invitation directly beneath', async () => {
    await renderPage(locale);
    const story = screen.getByTestId('commercial-story');
    const figure = within(story).getByTestId('commercial-team-image');
    const img = figure.querySelector('img') as HTMLImageElement;
    expect(img).toHaveAttribute('alt', c.story.imageAlt);
    expect(img.getAttribute('src')).toMatch(/team-human-centered-hr-\d+\.jpg$/u);
    expect(Number(img.getAttribute('width'))).toBe(1586);
    expect(Number(img.getAttribute('height'))).toBe(992);
    expect([...figure.querySelectorAll('source')].map((node) => node.getAttribute('type'))).toEqual(
      ['image/avif', 'image/webp'],
    );
    expect(figure.querySelector('figcaption')).toBeNull();
    const invite = within(story).getByTestId('commercial-invite');
    expect(figure.compareDocumentPosition(invite) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(invite).toHaveTextContent(
      locale === 'en'
        ? 'Be among the first organizations to experience DivalHR.'
        : 'Faites partie des premières organisations à découvrir DivalHR.',
    );
    expect(within(invite).getByRole('link', { name: c.cta.demo })).toBeInTheDocument();
    expect(story.textContent).not.toMatch(/testimonial|témoignage|customer|client/iu);
  });

  it('states the payroll limitation, the lending disclaimer and the partner disclaimer', async () => {
    await renderPage(locale);
    expect(screen.getByTestId('commercial-payroll-disclosure')).toHaveTextContent(
      c.payroll.disclosure,
    );
    expect(c.payroll.disclosure).toContain(
      locale === 'en'
        ? 'does not mark employees paid merely because a file was generated'
        : 'ne marque pas un employé comme payé du simple fait qu’un fichier a été généré',
    );
    expect(screen.getByTestId('commercial-lending-disclosure')).toHaveTextContent(
      source.partnerDisclosure[locale],
    );
    expect(screen.getByTestId('commercial-partner-disclaimer')).toHaveTextContent(
      c.partners.disclaimer,
    );
  });

  it('routes the partner call to action to the existing application and lists the partner path', async () => {
    await renderPage(locale);
    const cta = screen.getByTestId('commercial-partner-cta');
    expect(cta).toHaveAttribute('href', '/partners/apply');
    expect(cta).toHaveTextContent(c.cta.partner);
    const partners = screen.getByTestId('commercial-partners');
    expect(partners.querySelectorAll('ol.commercial-path li')).toHaveLength(7);
    expect(partners.querySelectorAll('ul.commercial-chips li')).toHaveLength(7);
  });

  it('never describes a bank, operator, insurer or logo as connected, and shows no figures or endorsements', async () => {
    const { container } = await renderPage(locale);
    const text = container.textContent;
    for (const claim of CLAIMS) expect(text, `forbidden claim ${claim}`).not.toMatch(claim);
    expect(text).not.toMatch(SYNTHETIC);
    expect(text).not.toMatch(/\d[\d\s,.]*\s?(%|\+)/u);
    for (const brand of container.querySelectorAll(
      '[data-testid="commercial-integration-brand"]',
    )) {
      expect(CAPABILITY_IDS.has(brand.getAttribute('data-capability') as string)).toBe(true);
    }
    for (const logo of container.querySelectorAll('.commercial-integration__logo')) {
      expect(logo).toHaveAttribute('alt', '');
    }
  });

  it('describes the mobile web experience accurately', async () => {
    await renderPage(locale);
    expect(screen.getByTestId('commercial-gallery')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/native|natives?\b/iu);
  });

  it('keeps the security copy free of certification badges and compliance claims', async () => {
    await renderPage(locale);
    const security = screen.getByTestId('commercial-security');
    expect(security).toHaveTextContent(c.security.intro);
    expect(security.querySelectorAll('li[data-capability]').length).toBeGreaterThanOrEqual(6);
    expect(security.querySelector('img')).toBeNull();
  });

  it('ends with the final call to action and opens the business contact only, with no form', async () => {
    await renderPage(locale);
    expect(screen.getByRole('heading', { level: 2, name: c.finalCta.title })).toBeInTheDocument();
    expect(document.querySelector('main form, main input, main textarea')).toBeNull();
    for (const link of document.querySelectorAll<HTMLAnchorElement>('main a[href^="mailto:"]'))
      expect(link.getAttribute('href')).toMatch(/^mailto:contact@dival\.ai\?subject=/u);
  });

  it('has a complete footer without a dead link, one language switcher in the header and no social row until profiles are verified', async () => {
    await renderPage(locale);
    const footer = document.querySelector('footer') as HTMLElement;
    const hrefs = within(footer)
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'));
    expect(hrefs).toEqual([
      '/#product',
      '/#solutions',
      '/#payroll',
      '/#services',
      '/#partners',
      '/#security',
      '/evaluation?intent=demo',
      'mailto:contact@dival.ai',
      '/partners/apply',
      '/legal/privacy',
      '/legal/terms',
      '/legal/accessibility',
    ]);
    expect(within(footer).getByText(c.footer.tagline)).toBeInTheDocument();
    expect(within(footer).getByText(c.footer.copyright)).toBeInTheDocument();
    expect(within(footer).getByRole('button', { name: c.nav.signIn })).toBeInTheDocument();
    expect(within(footer).getByRole('button', { name: c.footer.backToTop })).toBeInTheDocument();
    expect(footer.querySelector('[data-testid="commercial-social"]')).toBeNull();
    expect(footer.textContent).not.toMatch(INTERNAL_LANGUAGE);
    // The e2e sign-in helper and the existing specs click exactly one plain language button.
    expect(
      screen.getAllByRole('button', {
        name: locale === 'fr' ? /^Français$/u : /^English$/u,
      }),
    ).toHaveLength(1);
  });

  it('applies the visitor wording guard to metadata text, never to URL-valued metadata (A3)', async () => {
    await renderPage(locale);
    const isUrlValue = (value: string) => /^(https?:)?\/\/\S+$|^\/\S*$/u.test(value.trim());
    const entries = [...document.head.querySelectorAll('meta[content]')].map((node) => ({
      key: node.getAttribute('property') ?? node.getAttribute('name') ?? '',
      value: node.getAttribute('content') ?? '',
    }));
    // The share image is a URL whose file name is not copy: it is exempt, and the exemption is by value.
    const image = entries.find((entry) => entry.key === 'og:image');
    expect(image && isUrlValue(image.value)).toBe(true);
    const readable = entries.filter((entry) => !isUrlValue(entry.value));
    expect(readable.map((entry) => entry.key)).toEqual(
      expect.arrayContaining(['description', 'og:title', 'og:description', 'og:image:alt']),
    );
    for (const entry of readable) expect(entry.value, entry.key).not.toMatch(INTERNAL_LANGUAGE);
    expect(document.title).not.toMatch(INTERNAL_LANGUAGE);
  });

  it('sets localized metadata, canonical URL and truthful structured data', async () => {
    await renderPage(locale);
    expect(document.title).toBe(c.meta.title);
    const meta = (selector: string) =>
      document.head.querySelector(selector)?.getAttribute('content');
    expect(meta('meta[name="description"]')).toBe(c.meta.description);
    expect(meta('meta[property="og:title"]')).toBe(c.meta.ogTitle);
    expect(meta('meta[property="og:description"]')).toBe(c.meta.ogDescription);
    expect(meta('meta[property="og:image:alt"]')).toBe(c.meta.ogImageAlt);
    expect(meta('meta[property="og:locale"]')).toBe(locale === 'en' ? 'en_US' : 'fr_FR');
    expect(document.head.querySelector('link[rel="canonical"]')).toHaveAttribute(
      'href',
      `${window.location.origin}/`,
    );
    const data = JSON.parse(
      document.head.querySelector('script#commercial-jsonld')?.textContent ?? '{}',
    ) as {
      '@graph': { '@type': string }[];
    };
    expect(data['@graph'].map((node) => node['@type'])).toEqual([
      'Organization',
      'SoftwareApplication',
    ]);
    expect(JSON.stringify(data)).not.toMatch(
      /aggregateRating|offers|review|price|award|telephone|address/u,
    );
    // LAUNCH-003 (E1): the structured data names only the approved country, in the page language.
    expect(
      (data['@graph'][1] as unknown as { areaServed: { '@type': string; name: string }[] })
        .areaServed,
    ).toEqual([
      {
        '@type': 'Country',
        name:
          locale === 'en' ? 'Democratic Republic of the Congo' : 'République démocratique du Congo',
      },
    ]);
  });

  it('has no accessibility violations that a DOM-only check can find', async () => {
    const { container } = await renderPage(locale);
    const results = await axe.run(container, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
    const headings = [...container.querySelectorAll('h1, h2, h3, h4')].map((h) =>
      Number(h.tagName.slice(1)),
    );
    expect(headings.filter((level) => level === 1)).toHaveLength(1);
    headings.forEach((level, index) => {
      if (index > 0) expect(level - (headings[index - 1] as number)).toBeLessThanOrEqual(1);
    });
  });
});

describe('language switch', () => {
  it('switches the whole page, the document language and the metadata without losing the route', async () => {
    await renderPage('en');
    const user = userEvent.setup();
    await user.click(screen.getAllByRole('button', { name: 'Français' })[0] as HTMLElement);
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(
      resources.fr.common.commercial.hero.title,
    );
    expect(document.documentElement.lang).toBe('fr');
    expect(document.title).toBe(resources.fr.common.commercial.meta.title);
    expect(window.location.pathname).toBe('/');
  });
});

describe.each(['en', 'fr'] as const)('legal pages (%s)', (locale) => {
  it.each(['privacy', 'terms', 'accessibility'] as const)(
    '%s opens with a heading and a way back',
    async (kind) => {
      await renderApp(`/legal/${kind}`, locale);
      const c = resources[locale].common.commercial;
      expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(
        c.legal[kind].title,
      );
      expect(screen.getByRole('link', { name: c.legal.back })).toHaveAttribute('href', '/');
    },
  );
});

describe('metadata helpers', () => {
  it('emits only an organization and a software application, never ratings, prices or reviews', () => {
    const data = structuredData('https://example.test', 'x');
    expect(JSON.stringify(data)).not.toMatch(/aggregateRating|offers|review|price|award/u);
    const restore = applyPageMeta({
      title: 't',
      description: 'd',
      ogTitle: 'o',
      ogDescription: 'od',
      ogImageAlt: 'a',
      locale: 'en',
    });
    expect(document.title).toBe('t');
    restore();
  });
});
