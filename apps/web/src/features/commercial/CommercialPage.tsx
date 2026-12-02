import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../ui/Icon';
import {
  AvailabilityLink,
  DemoLink,
  EvaluationLink,
  SignInButton,
  TalkLink,
} from './CommercialFrame';
import { COVERAGE_COUNTRIES, coreHrLabel, payrollLabel } from './coverage';
import { Gallery, HeroShot, TeamPicture } from './CommercialMedia';
import { INTEGRATION_GROUPS, type IntegrationEntry } from './integrations';
import { AppLink } from './origins';
import { capabilityOf, langOf, PILLARS } from './truth';

/**
 * LAUNCH-004 (Issue #228) and LAUNCH-004B (Issue #240): the public commercial page. It sells
 * outcomes and capabilities in customer language and renders no status, environment or delivery
 * vocabulary. Copy lives in the `commercial.*` locale keys. Every claim still maps to a launch-truth
 * record through `data-capability`; a capability that is only PLANNED is never rendered, and wording
 * that depends on configuration or on an approved partner carries that dependency itself. No figures,
 * customers, logos-as-endorsement, ratings or testimonials appear anywhere.
 */

const PILLAR_ICON: Record<string, IconName> = {
  people: 'people',
  'leave-scheduling': 'calendar',
  'attendance-time': 'clock',
  payroll: 'payroll',
  'payments-accounting': 'bank',
  'employee-services': 'handshake',
  intelligence: 'spark',
};

const PILLAR_TARGET: Record<string, string> = {
  people: 'solutions',
  'leave-scheduling': 'solutions',
  'attendance-time': 'solutions',
  payroll: 'payroll',
  'payments-accounting': 'payroll',
  'employee-services': 'services',
  intelligence: 'ai',
};

/** Where a pillar's customer limitation is anchored in the truth file, when it has one. */
const PILLAR_NOTE_CAPABILITY: Record<string, string> = {
  payroll: 'statutory-rule-packs',
  'payments-accounting': 'real-payment-delivery',
  'employee-services': 'partner-network-activation',
  intelligence: 'whatsapp-notifications',
};

const PILLAR_TONE: Record<string, string> = {
  people: 'teal',
  'leave-scheduling': 'cyan',
  'attendance-time': 'violet',
  payroll: 'yellow',
  'payments-accounting': 'coral',
  'employee-services': 'violet',
  intelligence: 'teal',
};

const TRUST: readonly { key: string; icon: IconName; capability: string }[] = [
  { key: 'languages', icon: 'globe', capability: 'bilingual-experience' },
  { key: 'access', icon: 'shield', capability: 'security-tenant-isolation' },
  { key: 'mfa', icon: 'key', capability: 'access-mfa' },
  { key: 'traceable', icon: 'rotation', capability: 'security-append-only-history' },
  { key: 'selfService', icon: 'user', capability: 'employee-self-service' },
];

const OUTCOMES = [
  'spreadsheets',
  'selfService',
  'payrollInputs',
  'traceable',
  'distributed',
  'partners',
] as const;
const OUTCOME_TONE = ['violet', 'cyan', 'yellow', 'violet', 'cyan', 'coral'] as const;
const SECTORS = ['healthcare', 'education', 'ngo', 'finance', 'field', 'multisite'] as const;
const PAYROLL_POINTS: readonly { key: string; capability: string }[] = [
  { key: 'history', capability: 'compensation-history' },
  { key: 'time', capability: 'timesheets' },
  { key: 'review', capability: 'payroll-preparation' },
  { key: 'rules', capability: 'statutory-rule-packs' },
  { key: 'payslips', capability: 'payroll-approval-payslips' },
  { key: 'batches', capability: 'payment-preparation' },
  { key: 'reconciliation', capability: 'payment-reconciliation' },
  { key: 'journal', capability: 'accounting-journal-export' },
];
const WELLNESS_STEPS = ['activate', 'consent', 'disclose', 'decide', 'repay'] as const;
const WELLNESS_STATEMENTS = [
  'notLender',
  'noGuarantee',
  'noHidden',
  'privateChoices',
  'availability',
] as const;
const PARTNER_TYPES = [
  'banks',
  'mfi',
  'payments',
  'insurance',
  'health',
  'telecom',
  'software',
] as const;
const PARTNER_PATH = [
  'apply',
  'diligence',
  'scope',
  'review',
  'activate',
  'limited',
  'broader',
] as const;
const SECURITY_ITEMS: readonly { key: string; capability: string; icon: IconName }[] = [
  { key: 'isolation', capability: 'security-tenant-isolation', icon: 'structure' },
  { key: 'mfa', capability: 'access-mfa', icon: 'key' },
  { key: 'scoped', capability: 'access-mfa', icon: 'user' },
  { key: 'appendOnly', capability: 'security-append-only-history', icon: 'rotation' },
  { key: 'encrypted', capability: 'security-encrypted-data', icon: 'shield' },
  { key: 'exports', capability: 'security-controlled-exports', icon: 'folder' },
  { key: 'requests', capability: 'privacy-requests', icon: 'contract' },
  { key: 'retention', capability: 'retention-governance', icon: 'clock' },
];
/** The integration groups the page shows; a group that is only planned is not part of the page. */
const INTEGRATION_GROUP_IDS = ['available', 'designed', 'partner'] as const;

function Kicker({ children }: { children: string }) {
  return <p className="commercial-kicker">{children}</p>;
}

function Hero() {
  const { t } = useTranslation();
  return (
    <section className="commercial-hero" aria-labelledby="commercial-hero-title">
      <span className="commercial-shape commercial-shape--ring" aria-hidden="true" />
      <span className="commercial-shape commercial-shape--dot" aria-hidden="true" />
      <div className="commercial-container commercial-hero__grid">
        <div className="commercial-hero__copy">
          <h1 id="commercial-hero-title">{t('commercial.hero.title')}</h1>
          <p className="commercial-hero__body">{t('commercial.hero.body')}</p>
          <div className="commercial-hero__actions">
            <EvaluationLink className="button" />
            <DemoLink className="button button--secondary commercial-on-dark" />
            <a className="button button--secondary commercial-on-dark" href="#product">
              {t('commercial.cta.explore')}
            </a>
          </div>
        </div>
        <HeroShot />
      </div>
    </section>
  );
}

function TrustStrip() {
  const { t } = useTranslation();
  return (
    <section className="commercial-trust" aria-label={t('commercial.trust.label')}>
      <ul className="commercial-container">
        {TRUST.map(({ key, icon, capability }) => (
          <li key={key} data-capability={capability}>
            <Icon name={icon} />
            {t(`commercial.trust.${key}`)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Platform() {
  const { t, i18n } = useTranslation();
  const lang = langOf(i18n.resolvedLanguage);
  return (
    <section
      id="product"
      className="commercial-section commercial-platform"
      aria-labelledby="commercial-product-title"
      tabIndex={-1}
    >
      <div className="commercial-container">
        <div className="commercial-heading">
          <Kicker>{t('commercial.platform.kicker')}</Kicker>
          <h2 id="commercial-product-title">{t('commercial.platform.title')}</h2>
          <p className="commercial-lead">{t('commercial.platform.intro')}</p>
        </div>
        <ul className="commercial-pillars">
          {PILLARS.map((pillar) => {
            const noteKey = `commercial.platform.notes.${pillar.id}`;
            const hasNote = i18n.exists(noteKey);
            return (
              <li
                key={pillar.id}
                data-pillar={pillar.id}
                className={`commercial-pillar commercial-tone--${PILLAR_TONE[pillar.id] ?? 'teal'}`}
              >
                <span className="commercial-tile-icon">
                  <Icon name={PILLAR_ICON[pillar.id] ?? 'home'} />
                </span>
                <h3>{t(`commercial.platform.pillars.${pillar.id}.title`)}</h3>
                <p>{t(`commercial.platform.pillars.${pillar.id}.outcome`)}</p>
                <ul className="commercial-capabilities">
                  {pillar.capabilities.map((id) => (
                    <li key={id} data-capability={id}>
                      {capabilityOf(id).name[lang]}
                    </li>
                  ))}
                </ul>
                {hasNote && (
                  <p
                    className="commercial-pillar__note"
                    data-capability={PILLAR_NOTE_CAPABILITY[pillar.id]}
                  >
                    {t(noteKey)}
                  </p>
                )}
                <a className="commercial-more" href={`#${PILLAR_TARGET[pillar.id] ?? 'product'}`}>
                  {t('commercial.cta.learnMore')}
                  <span className="visually-hidden">
                    {' '}
                    — {t(`commercial.platform.pillars.${pillar.id}.title`)}
                  </span>
                  <Icon name="chevronRight" />
                </a>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

function Solutions() {
  const { t } = useTranslation();
  return (
    <section
      id="solutions"
      className="commercial-section commercial-solutions"
      aria-labelledby="commercial-solutions-title"
      tabIndex={-1}
    >
      <div className="commercial-container">
        <div className="commercial-heading">
          <Kicker>{t('commercial.outcomes.kicker')}</Kicker>
          <h2 id="commercial-solutions-title">{t('commercial.outcomes.title')}</h2>
        </div>
        <ul className="commercial-outcomes">
          {OUTCOMES.map((key, index) => (
            <li key={key} className={`commercial-tone--${OUTCOME_TONE[index] ?? 'violet'}`}>
              <span className="commercial-outcomes__number" aria-hidden="true">
                {index + 1}
              </span>
              <h3>{t(`commercial.outcomes.items.${key}.title`)}</h3>
              <p>{t(`commercial.outcomes.items.${key}.description`)}</p>
            </li>
          ))}
        </ul>
        <h3 className="commercial-subtitle">{t('commercial.outcomes.sectorsTitle')}</h3>
        <ul className="commercial-chips">
          {SECTORS.map((key) => (
            <li key={key}>{t(`commercial.outcomes.sectors.${key}`)}</li>
          ))}
        </ul>
        <p className="commercial-legend-note">{t('commercial.outcomes.sectorsNote')}</p>
      </div>
    </section>
  );
}

function Story() {
  const { t } = useTranslation();
  return (
    <section
      className="commercial-section commercial-story"
      aria-labelledby="commercial-story-title"
      data-testid="commercial-story"
    >
      <div className="commercial-container">
        <div className="commercial-heading commercial-heading--center">
          <Kicker>{t('commercial.story.kicker')}</Kicker>
          <h2 id="commercial-story-title">{t('commercial.story.title')}</h2>
          <p className="commercial-lead">{t('commercial.story.body')}</p>
        </div>
        <figure className="commercial-story__figure" data-testid="commercial-team-image">
          <TeamPicture />
        </figure>
        <div className="commercial-invite" data-testid="commercial-invite">
          <h3>{t('commercial.story.inviteTitle')}</h3>
          <p>{t('commercial.story.inviteBody')}</p>
          <div className="commercial-hero__actions">
            <DemoLink className="button" />
            <TalkLink className="button button--secondary" />
          </div>
        </div>
      </div>
    </section>
  );
}

function Intelligence() {
  const { t } = useTranslation();
  return (
    <section
      id="ai"
      className="commercial-section commercial-ai"
      aria-labelledby="commercial-ai-title"
      tabIndex={-1}
    >
      <div className="commercial-container commercial-ai__grid">
        <div>
          <Kicker>{t('commercial.ai.kicker')}</Kicker>
          <h2 id="commercial-ai-title">{t('commercial.ai.title')}</h2>
        </div>
        <p className="commercial-lead" data-capability="grounded-summaries">
          {t('commercial.ai.now')}
        </p>
      </div>
    </section>
  );
}

function Payroll() {
  const { t, i18n } = useTranslation();
  const lang = langOf(i18n.resolvedLanguage);
  return (
    <section
      id="payroll"
      className="commercial-section commercial-payroll"
      aria-labelledby="commercial-payroll-title"
      tabIndex={-1}
      data-testid="commercial-payroll"
    >
      <div className="commercial-container">
        <div className="commercial-heading">
          <Kicker>{t('commercial.payroll.kicker')}</Kicker>
          <h2 id="commercial-payroll-title">{t('commercial.payroll.title')}</h2>
          <p className="commercial-lead">{t('commercial.payroll.intro')}</p>
        </div>
        <ol className="commercial-flow">
          {PAYROLL_POINTS.map(({ key, capability }) => (
            <li key={key} data-capability={capability}>
              <span className="commercial-flow__label">
                {t(`commercial.payroll.points.${key}`)}
              </span>
              <span className="commercial-flow__detail">{capabilityOf(capability)[lang]}</span>
            </li>
          ))}
        </ol>
        <p className="commercial-disclosure" data-testid="commercial-payroll-disclosure">
          <Icon name="info" />
          {t('commercial.payroll.disclosure')}
        </p>
      </div>
    </section>
  );
}

function Services() {
  const { t } = useTranslation();
  return (
    <section
      id="services"
      className="commercial-section commercial-services"
      aria-labelledby="commercial-services-title"
      tabIndex={-1}
      data-testid="commercial-wellness"
      data-capability="salary-advances"
    >
      <div className="commercial-container">
        <div className="commercial-heading">
          <Kicker>{t('commercial.wellness.kicker')}</Kicker>
          <h2 id="commercial-services-title">{t('commercial.wellness.title')}</h2>
          <p className="commercial-lead" data-capability="partner-referral">
            {t('commercial.wellness.intro')}
          </p>
        </div>
        <ol className="commercial-steps">
          {WELLNESS_STEPS.map((key) => (
            <li key={key}>
              <h3>{t(`commercial.wellness.steps.${key}.title`)}</h3>
              <p>{t(`commercial.wellness.steps.${key}.description`)}</p>
            </li>
          ))}
        </ol>
        <ul className="commercial-statements">
          {WELLNESS_STATEMENTS.map((key) => (
            <li key={key}>
              <Icon name="check" />
              {t(`commercial.wellness.statements.${key}`)}
            </li>
          ))}
        </ul>
        <p className="commercial-disclosure" data-testid="commercial-lending-disclosure">
          <Icon name="info" />
          {t('commercial.wellness.disclosure')}
        </p>
      </div>
    </section>
  );
}

function IntegrationItem({ entry }: { entry: IntegrationEntry }) {
  const { t } = useTranslation();
  if (entry.kind === 'generic') {
    return (
      <li className="commercial-integration" data-kind="generic" data-capability={entry.capability}>
        <Icon name={entry.icon} />
        <span>{t(`commercial.integrations.entries.${entry.key}`)}</span>
      </li>
    );
  }
  return (
    <li
      className="commercial-integration"
      data-kind={entry.logo ? 'logo' : 'name'}
      data-testid="commercial-integration-brand"
      data-capability={entry.capability}
    >
      {entry.logo && (
        // The visible name carries the meaning; the mark is not announced a second time.
        <img
          className="commercial-integration__logo"
          src={`${import.meta.env.BASE_URL}brands/${entry.logo}`}
          alt=""
          width="20"
          height="20"
          loading="lazy"
        />
      )}
      <span>{entry.name}</span>
    </li>
  );
}

function Integrations() {
  const { t } = useTranslation();
  const groups = INTEGRATION_GROUPS.filter((group) =>
    (INTEGRATION_GROUP_IDS as readonly string[]).includes(group.id),
  );
  return (
    <div className="commercial-integrations" data-testid="commercial-integrations">
      <Kicker>{t('commercial.integrations.kicker')}</Kicker>
      <h3>{t('commercial.integrations.title')}</h3>
      <p className="commercial-lead">{t('commercial.integrations.intro')}</p>
      <div className="commercial-integration-groups">
        {groups.map((group) => (
          <section
            key={group.id}
            data-integration-group={group.id}
            aria-labelledby={`commercial-int-${group.id}`}
          >
            <h4 id={`commercial-int-${group.id}`}>
              {t(`commercial.integrations.groups.${group.id}`)}
            </h4>
            <ul>
              {group.entries.map((entry) => (
                <IntegrationItem
                  key={entry.kind === 'generic' ? entry.key : entry.name}
                  entry={entry}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
      <p className="commercial-legend-note">{t('commercial.integrations.logoNote')}</p>
    </div>
  );
}

function Partners() {
  const { t } = useTranslation();
  return (
    <section
      id="partners"
      className="commercial-section commercial-partners"
      aria-labelledby="commercial-partners-title"
      tabIndex={-1}
      data-testid="commercial-partners"
    >
      <div className="commercial-container">
        <div className="commercial-heading">
          <Kicker>{t('commercial.partners.kicker')}</Kicker>
          <h2 id="commercial-partners-title">{t('commercial.partners.title')}</h2>
          <p className="commercial-lead" data-capability="partner-network-activation">
            {t('commercial.partners.intro')}
          </p>
        </div>
        <h3 className="commercial-subtitle">{t('commercial.partners.typesTitle')}</h3>
        <ul className="commercial-chips" data-capability="partner-health-insurance-telecom">
          {PARTNER_TYPES.map((key) => (
            <li key={key}>{t(`commercial.partners.types.${key}`)}</li>
          ))}
        </ul>
        <h3 className="commercial-subtitle">{t('commercial.partners.pathTitle')}</h3>
        <ol className="commercial-path" data-capability="partner-applications">
          {PARTNER_PATH.map((key) => (
            <li key={key}>{t(`commercial.partners.path.${key}`)}</li>
          ))}
        </ol>
        <p className="commercial-disclosure" data-testid="commercial-partner-disclaimer">
          <Icon name="info" />
          {t('commercial.partners.disclaimer')}
        </p>
        <p>
          <AppLink className="button" data-testid="commercial-partner-cta" to="/partners/apply">
            {t('commercial.cta.partner')}
          </AppLink>
        </p>
        <Integrations />
      </div>
    </section>
  );
}

function Security() {
  const { t } = useTranslation();
  return (
    <section
      id="security"
      className="commercial-section commercial-security-band"
      aria-labelledby="commercial-security-title"
      tabIndex={-1}
      data-testid="commercial-security"
    >
      <div className="commercial-container">
        <div className="commercial-heading">
          <Kicker>{t('commercial.security.kicker')}</Kicker>
          <h2 id="commercial-security-title">{t('commercial.security.title')}</h2>
          <p className="commercial-lead">{t('commercial.security.intro')}</p>
        </div>
        <ul className="commercial-security">
          {SECURITY_ITEMS.map(({ key, capability, icon }) => (
            <li key={key} data-capability={capability}>
              <span className="commercial-tile-icon">
                <Icon name={icon} />
              </span>
              <h3>{t(`commercial.security.items.${key}.title`)}</h3>
              <p>{t(`commercial.security.items.${key}.description`)}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Coverage() {
  const { t, i18n } = useTranslation();
  const lang = langOf(i18n.resolvedLanguage);
  return (
    <section
      id="coverage"
      className="commercial-section commercial-coverage"
      aria-labelledby="commercial-coverage-title"
      tabIndex={-1}
      data-testid="commercial-coverage"
    >
      <div className="commercial-container">
        <div className="commercial-heading">
          <Kicker>{t('commercial.coverage.kicker')}</Kicker>
          <h2 id="commercial-coverage-title">{t('commercial.coverage.title')}</h2>
          <p className="commercial-lead">{t('commercial.coverage.intro')}</p>
        </div>
        <ul className="commercial-coverage__cards">
          {COVERAGE_COUNTRIES.map((country) => (
            <li
              key={country.code}
              className="commercial-coverage__card"
              data-country={country.code}
              data-core-hr={country.coreHr}
              data-payroll={country.payroll}
            >
              <h3>{country.name[lang]}</h3>
              <dl>
                <div data-capability={country.coreHrCapabilities[1]}>
                  <dt>{t('commercial.coverage.coreHr')}</dt>
                  <dd>
                    <strong>{coreHrLabel(country.coreHr, lang)}</strong>
                    <span>{t('commercial.coverage.coreHrNote')}</span>
                  </dd>
                </div>
                <div data-capability={country.payrollCapability}>
                  <dt>{t('commercial.coverage.payroll')}</dt>
                  <dd>
                    <strong>{payrollLabel(country.payroll, lang)}</strong>
                    <span>{t('commercial.coverage.payrollCore')}</span>
                  </dd>
                </div>
              </dl>
            </li>
          ))}
          <li
            className="commercial-coverage__card commercial-coverage__card--other"
            data-country="other"
          >
            <h3>{t('commercial.coverage.otherTitle')}</h3>
            <p>{t('commercial.coverage.otherBody')}</p>
            <p>
              <AvailabilityLink className="button" />
            </p>
          </li>
        </ul>
        <p className="commercial-disclosure" data-testid="commercial-coverage-disclosure">
          <Icon name="info" />
          {t('commercial.coverage.disclosure')}
        </p>
      </div>
    </section>
  );
}

function FinalCta() {
  const { t } = useTranslation();
  return (
    <section className="commercial-cta" aria-labelledby="commercial-cta-title">
      <span className="commercial-shape commercial-shape--ring" aria-hidden="true" />
      <div className="commercial-container">
        <h2 id="commercial-cta-title">{t('commercial.finalCta.title')}</h2>
        <p>{t('commercial.finalCta.body')}</p>
        <div className="commercial-hero__actions">
          <EvaluationLink className="button" />
          <DemoLink className="button button--secondary commercial-on-dark" />
          <TalkLink className="button button--secondary commercial-on-dark" />
          <SignInButton className="button button--secondary commercial-on-dark" />
        </div>
      </div>
    </section>
  );
}

export default function CommercialPage() {
  return (
    <>
      <Hero />
      <TrustStrip />
      <Platform />
      <Solutions />
      <Story />
      <Gallery />
      <Payroll />
      <Services />
      <Intelligence />
      <Partners />
      <Security />
      <Coverage />
      <FinalCta />
    </>
  );
}
