import { SUPPORTED_LOCALES } from '@divalhr/localization';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { useAuth } from '../../auth/AuthProvider';
import { BrandMark, LanguageSwitcher, Wordmark } from '../../shell/controls';
import { Icon } from '../../ui/Icon';
import { evaluationPath, type Intent } from '../evaluation/evaluation';
import './commercial.css';
import { applyPageMeta } from './metadata';
import { appUrl, AppLink, onPublicOrigin } from './origins';
import { SocialRow } from './social';
import { langOf } from './truth';

/**
 * LAUNCH-004 (Issue #228) and LAUNCH-004B (Issue #240): the frame of the public commercial website,
 * shown to anonymous visitors at `/` and on the legal pages. It is customer-facing marketing: it
 * carries no environment label, no status and no delivery vocabulary. Signed-in users keep the
 * application shell. "Sign in" starts the existing Authorization Code + PKCE flow and returns to `/`.
 */
export const CONTACT_EMAIL = 'contact@dival.ai';

export function contactHref(subject: string): string {
  return `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(subject)}`;
}

export const NAV_SECTIONS = [
  'product',
  'solutions',
  'payroll',
  'services',
  'partners',
  'security',
] as const;

export function SignInButton({ className }: { className: string }) {
  const { t } = useTranslation();
  const { signIn } = useAuth();
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        // On the public origin the identity flow does not exist: continue on the application origin.
        if (onPublicOrigin()) window.location.assign(appUrl('/'));
        else void signIn('/');
      }}
    >
      <Icon name="signIn" />
      {t('commercial.nav.signIn')}
    </button>
  );
}

/** LAUNCH-003 (E2): every conversion call to action opens the one request flow with its intent. */
function IntentLink({
  className,
  intent,
  labelKey,
  testId,
}: {
  className: string;
  intent: Intent;
  labelKey: string;
  testId?: string;
}) {
  const { t } = useTranslation();
  return (
    <AppLink className={className} to={evaluationPath(intent)} data-testid={testId}>
      {t(labelKey)}
    </AppLink>
  );
}

export function DemoLink({ className }: { className: string }) {
  return <IntentLink className={className} intent="DEMO" labelKey="commercial.cta.demo" />;
}

export function EvaluationLink({ className }: { className: string }) {
  return (
    <IntentLink
      className={className}
      intent="EVALUATION"
      labelKey="commercial.cta.evaluation"
      testId="commercial-evaluation-cta"
    />
  );
}

/** LAUNCH-003 (E1): the honest alternative to an unsupported coverage claim. */
export function AvailabilityLink({ className }: { className: string }) {
  return (
    <IntentLink
      className={className}
      intent="AVAILABILITY"
      labelKey="commercial.cta.availability"
      testId="commercial-availability-cta"
    />
  );
}

export function TalkLink({ className }: { className: string }) {
  const { t } = useTranslation();
  return (
    <a className={className} href={contactHref(t('commercial.cta.talkSubject'))}>
      {t('commercial.cta.talk')}
    </a>
  );
}

/**
 * The footer's language selection. Its buttons are named "Switch language to <language>" so the
 * header switcher stays the only control with the plain language name (one per page for assistive
 * technology and for the end-to-end helpers), and the visible name is contained in the accessible
 * name (WCAG 2.5.3).
 */
function FooterLanguage() {
  const { t, i18n } = useTranslation();
  return (
    <div
      className="commercial-footer__lang"
      role="group"
      aria-label={t('commercial.footer.language')}
    >
      {SUPPORTED_LOCALES.map((locale) => {
        const name = t(`locale.${locale}`);
        return (
          <button
            key={locale}
            type="button"
            lang={locale}
            className="commercial-footer__lang-option"
            aria-pressed={i18n.resolvedLanguage === locale}
            aria-label={t('commercial.footer.languageName', { name })}
            onClick={() => {
              void i18n.changeLanguage(locale);
            }}
          >
            {name}
          </button>
        );
      })}
    </div>
  );
}

function BackToTop() {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="commercial-top"
      onClick={() => {
        const reduced =
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
        // Return keyboard focus to the start of the page so the next Tab continues from the top.
        document.querySelector<HTMLElement>('.commercial-brand')?.focus({ preventScroll: true });
      }}
    >
      <Icon name="chevronUp" />
      {t('commercial.footer.backToTop')}
    </button>
  );
}

export function CommercialFrame({ children }: { children: ReactNode }) {
  const { t, i18n } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const lang = langOf(i18n.resolvedLanguage);

  useEffect(() => {
    return applyPageMeta({
      title: t('commercial.meta.title'),
      description: t('commercial.meta.description'),
      ogTitle: t('commercial.meta.ogTitle'),
      ogDescription: t('commercial.meta.ogDescription'),
      ogImageAlt: t('commercial.meta.ogImageAlt'),
      locale: lang,
    });
  }, [t, lang]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        menuButton.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const sectionLinks = (onClick?: () => void) =>
    NAV_SECTIONS.map((section) => (
      <li key={section}>
        <a href={`/#${section}`} onClick={onClick}>
          {t(`commercial.nav.${section}`)}
        </a>
      </li>
    ));

  return (
    <div className="commercial" data-testid="landing">
      <a className="skip-link" href="#main-content">
        {t('nav.skipToContent')}
      </a>
      <header className="commercial-header">
        <div className="commercial-container commercial-header__row">
          <Link className="commercial-brand" to="/">
            <BrandMark />
            <span className="commercial-brand__name">
              <Wordmark />
            </span>
          </Link>
          <nav className="commercial-nav" aria-label={t('commercial.nav.label')}>
            <ul>{sectionLinks()}</ul>
          </nav>
          <span className="commercial-spacer" />
          <DemoLink className="button commercial-header__demo" />
          <LanguageSwitcher />
          <SignInButton className="button button--secondary commercial-header__signin" />
          <button
            ref={menuButton}
            type="button"
            className="commercial-menu-button"
            aria-expanded={menuOpen}
            aria-controls={menuId}
            onClick={() => {
              setMenuOpen((open) => !open);
            }}
          >
            <Icon name={menuOpen ? 'close' : 'menu'} />
            <span className="visually-hidden">{t('commercial.nav.menu')}</span>
          </button>
        </div>
        <div
          id={menuId}
          className="commercial-container commercial-menu"
          hidden={!menuOpen}
          data-testid="commercial-menu"
        >
          <nav aria-label={t('commercial.nav.label')}>
            <ul>
              {sectionLinks(() => {
                setMenuOpen(false);
              })}
            </ul>
          </nav>
          <div className="commercial-menu__actions">
            <DemoLink className="button" />
            <TalkLink className="button button--secondary" />
            <SignInButton className="button button--secondary" />
          </div>
        </div>
      </header>
      <main id="main-content" className="commercial-main" tabIndex={-1}>
        {children}
      </main>
      <footer className="commercial-footer" aria-label={t('commercial.footer.label')}>
        <div className="commercial-container">
          <div className="commercial-footer__grid">
            <div className="commercial-footer__identity">
              <span className="commercial-brand">
                <BrandMark />
                <span className="commercial-brand__name">
                  <Wordmark />
                </span>
              </span>
              <p>{t('commercial.footer.tagline')}</p>
            </div>
            <nav aria-labelledby="commercial-footer-explore">
              <h2 className="commercial-footer__heading" id="commercial-footer-explore">
                {t('commercial.footer.explore')}
              </h2>
              <ul className="commercial-footer__links">
                {NAV_SECTIONS.map((section) => (
                  <li key={section}>
                    <a href={`/#${section}`}>{t(`commercial.footer.${section}`)}</a>
                  </li>
                ))}
              </ul>
            </nav>
            <nav aria-labelledby="commercial-footer-contact">
              <h2 className="commercial-footer__heading" id="commercial-footer-contact">
                {t('commercial.footer.company')}
              </h2>
              <ul className="commercial-footer__links">
                <li>
                  <a href={contactHref(t('commercial.cta.demoSubject'))}>
                    {t('commercial.footer.demo')}
                  </a>
                </li>
                <li>
                  <a href={`mailto:${CONTACT_EMAIL}`}>{t('commercial.footer.contact')}</a>
                </li>
                <li>
                  <AppLink to="/partners/apply">
                    {t('commercial.footer.partnerApplication')}
                  </AppLink>
                </li>
                <li>
                  <SignInButton className="commercial-linkbutton" />
                </li>
              </ul>
            </nav>
            <nav aria-labelledby="commercial-footer-legal">
              <h2 className="commercial-footer__heading" id="commercial-footer-legal">
                {t('commercial.footer.legalTitle')}
              </h2>
              <ul className="commercial-footer__links">
                <li>
                  <Link to="/legal/privacy">{t('commercial.footer.privacy')}</Link>
                </li>
                <li>
                  <Link to="/legal/terms">{t('commercial.footer.terms')}</Link>
                </li>
                <li>
                  <Link to="/legal/accessibility">{t('commercial.footer.accessibility')}</Link>
                </li>
              </ul>
              <FooterLanguage />
            </nav>
          </div>
          <SocialRow />
          <div className="commercial-footer__bottom">
            <p>{t('commercial.footer.copyright')}</p>
            <BackToTop />
          </div>
        </div>
      </footer>
    </div>
  );
}
