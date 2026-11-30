import { useTranslation } from 'react-i18next';

/**
 * LAUNCH-004B (Issue #240): the one typed social-link configuration. Only an entry with a verified
 * HTTPS profile URL on the network's own host renders; every other network is omitted, never shown
 * as a placeholder, a platform home page or a dead link. Adding a verified profile is a one-line
 * change to SOCIAL_PROFILES below: no layout, locale or test change. Networks without a verified
 * profile are listed in docs/COMMERCIAL-LAUNCH-GAPS.md.
 */
export const SOCIAL_NETWORKS = ['linkedin', 'x', 'facebook', 'instagram', 'youtube'] as const;
export type SocialNetwork = (typeof SOCIAL_NETWORKS)[number];
export type SocialProfiles = Record<SocialNetwork, string | undefined>;

/** The verified profile URL of each network, or undefined while none has been verified. */
export const SOCIAL_PROFILES: SocialProfiles = {
  linkedin: undefined,
  x: undefined,
  facebook: undefined,
  instagram: undefined,
  youtube: undefined,
};

const HOSTS: Record<SocialNetwork, readonly string[]> = {
  linkedin: ['linkedin.com', 'www.linkedin.com'],
  x: ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'],
  facebook: ['facebook.com', 'www.facebook.com'],
  instagram: ['instagram.com', 'www.instagram.com'],
  youtube: ['youtube.com', 'www.youtube.com'],
};

/** True only for an https URL on the network's own host that points at a profile, not the home page. */
export function isVerifiedProfileUrl(network: SocialNetwork, value: string | undefined): boolean {
  if (!value) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    HOSTS[network].includes(url.hostname) &&
    url.pathname.replace(/\/+$/u, '').length > 1
  );
}

export function verifiedSocialLinks(
  profiles: SocialProfiles = SOCIAL_PROFILES,
): { network: SocialNetwork; url: string }[] {
  return SOCIAL_NETWORKS.flatMap((network) => {
    const url = profiles[network];
    return url && isVerifiedProfileUrl(network, url) ? [{ network, url }] : [];
  });
}

/** Simple original glyphs, drawn for this page; they stand for the network and carry no name. */
function Glyph({ network }: { network: SocialNetwork }) {
  switch (network) {
    case 'linkedin':
      return (
        <>
          <circle cx="6.5" cy="6.5" r="1.7" />
          <path d="M5 10h3v9H5z" />
          <path d="M11 10h2.8v1.3c.6-1 1.6-1.6 3-1.6 2.4 0 3.2 1.5 3.2 3.9V19h-3v-4.7c0-1.1-.3-1.8-1.3-1.8s-1.7.8-1.7 1.9V19h-3z" />
        </>
      );
    case 'x':
      return (
        <>
          <path d="M4 4h4.2l12 16H16z" />
          <path d="M19.5 4 13.2 11M4.5 20l6.3-7" fill="none" strokeWidth="1.8" />
        </>
      );
    case 'facebook':
      return (
        <path d="M13.5 20v-7h2.4l.4-2.8h-2.8V8.5c0-.8.3-1.4 1.5-1.4h1.4V4.6c-.3 0-1.1-.1-2.1-.1-2.1 0-3.5 1.3-3.5 3.6v2.1H8.4V13h2.4v7z" />
      );
    case 'instagram':
      return (
        <>
          <rect x="4" y="4" width="16" height="16" rx="4.5" fill="none" strokeWidth="1.8" />
          <circle cx="12" cy="12" r="3.6" fill="none" strokeWidth="1.8" />
          <circle cx="16.8" cy="7.2" r="1.1" />
        </>
      );
    case 'youtube':
      return (
        <>
          <rect x="3" y="6" width="18" height="12" rx="3.5" fill="none" strokeWidth="1.8" />
          <path d="m10.3 9.4 4.6 2.6-4.6 2.6z" />
        </>
      );
  }
}

export function SocialIcon({ network }: { network: SocialNetwork }) {
  return (
    <svg
      className="commercial-social__icon"
      viewBox="0 0 24 24"
      width="22"
      height="22"
      aria-hidden="true"
      focusable="false"
    >
      <Glyph network={network} />
    </svg>
  );
}

/** The footer row. Renders nothing at all (no heading, no empty list) while no profile is verified. */
export function SocialRow({ profiles }: { profiles?: SocialProfiles }) {
  const { t } = useTranslation();
  const links = verifiedSocialLinks(profiles);
  if (links.length === 0) return null;
  return (
    <div className="commercial-social" data-testid="commercial-social">
      <h2 className="commercial-footer__heading" id="commercial-social-title">
        {t('commercial.footer.follow')}
      </h2>
      <ul aria-labelledby="commercial-social-title">
        {links.map(({ network, url }) => {
          const name = t(`commercial.social.networks.${network}`);
          return (
            <li key={network}>
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                title={name}
                aria-label={t('commercial.social.external', { network: name })}
                data-network={network}
              >
                <SocialIcon network={network} />
                <span className="commercial-social__name">{name}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
