import { useTranslation } from 'react-i18next';
import manifest from './media.json';
import { langOf, type Lang } from './truth';

/**
 * LAUNCH-004 (Issue #228) and LAUNCH-004B (Issue #240): real-product screenshots and the team
 * image. Screens come from `media.json`, which docs/COMMERCIAL-SCREENSHOT-MANIFEST.md documents:
 * route, locale, viewport, release SHA and fixture for each capture. Nothing here is a mock-up, and
 * nothing below the first screen loads until it is near the viewport. Public derivatives are
 * cropped below the application header so no environment label is part of any image.
 */
export const SHOT_ORDER = ['admin-home', 'directory', 'payroll', 'employee-mobile'] as const;
export type ShotId = (typeof SHOT_ORDER)[number];
type Viewport = 'desktop' | 'mobile';

export interface Shot {
  id: ShotId;
  locale: Lang;
  viewport: Viewport;
  width: number;
  height: number;
  /** Public path without width suffix or extension, e.g. /commercial/product-en-admin-home-desktop */
  base: string;
  widths: number[];
}

export const SHOTS = (manifest as unknown as { shots: Shot[] }).shots;

export function shotFor(id: ShotId, lang: Lang, viewport?: Viewport): Shot | undefined {
  return SHOTS.find(
    (shot) =>
      shot.id === id && shot.locale === lang && (viewport ? shot.viewport === viewport : true),
  );
}

function srcSet(base: string, widths: readonly number[], extension: string): string {
  return widths.map((width) => `${base}-${width}.${extension} ${width}w`).join(', ');
}

interface PictureProps {
  base: string;
  widths: readonly number[];
  width: number;
  height: number;
  alt: string;
  sizes: string;
  priority?: boolean;
}

/** AVIF and WebP sources over a JPEG fallback, with intrinsic dimensions so nothing shifts. */
function ResponsivePicture({ base, widths, width, height, alt, sizes, priority }: PictureProps) {
  const largest = Math.max(...widths);
  return (
    <picture>
      <source type="image/avif" srcSet={srcSet(base, widths, 'avif')} sizes={sizes} />
      <source type="image/webp" srcSet={srcSet(base, widths, 'webp')} sizes={sizes} />
      <img
        src={`${base}-${largest}.jpg`}
        srcSet={srcSet(base, widths, 'jpg')}
        sizes={sizes}
        width={width}
        height={height}
        alt={alt}
        loading={priority ? 'eager' : 'lazy'}
        decoding="async"
        {...(priority ? { fetchPriority: 'high' as const } : {})}
      />
    </picture>
  );
}

export function ShotPicture({
  shot,
  alt,
  sizes,
  priority = false,
}: {
  shot: Shot;
  alt: string;
  sizes: string;
  priority?: boolean;
}) {
  return (
    <ResponsivePicture
      base={shot.base}
      widths={shot.widths}
      width={shot.width}
      height={shot.height}
      alt={alt}
      sizes={sizes}
      priority={priority}
    />
  );
}

/** The hero composition: the administrator workspace beside the employee view on a phone. */
export function HeroShot() {
  const { t, i18n } = useTranslation();
  const lang = langOf(i18n.resolvedLanguage);
  const desktop = shotFor('admin-home', lang, 'desktop');
  const phone = shotFor('employee-mobile', lang, 'mobile');
  if (!desktop) return null;
  return (
    <figure className="commercial-hero__shot" data-testid="commercial-hero-shot">
      <div className="commercial-hero__screen">
        <ShotPicture
          shot={desktop}
          alt={t('commercial.hero.screenshotAlt')}
          sizes="(min-width: 960px) 52vw, 92vw"
          priority
        />
      </div>
      {phone && (
        <div className="commercial-hero__phone" aria-hidden="true">
          <ShotPicture shot={phone} alt="" sizes="(min-width: 960px) 14vw, 30vw" />
        </div>
      )}
    </figure>
  );
}

/** The founder-approved team image: an illustration, never presented as a customer or a testimonial. */
export const TEAM_IMAGE = {
  base: '/commercial/team-human-centered-hr',
  widths: [640, 960, 1280, 1586],
  width: 1586,
  height: 992,
} as const;

export function TeamPicture() {
  const { t } = useTranslation();
  return (
    <ResponsivePicture
      {...TEAM_IMAGE}
      alt={t('commercial.story.imageAlt')}
      sizes="(min-width: 960px) 1100px, 92vw"
    />
  );
}

export function Gallery() {
  const { t, i18n } = useTranslation();
  const lang = langOf(i18n.resolvedLanguage);
  const shots = SHOT_ORDER.flatMap((id) => SHOTS.filter((s) => s.id === id && s.locale === lang));
  if (shots.length === 0) return null;
  return (
    <section
      className="commercial-section commercial-gallery-band"
      aria-labelledby="commercial-gallery-title"
      data-testid="commercial-gallery"
    >
      <div className="commercial-container">
        <h2 id="commercial-gallery-title">{t('commercial.media.galleryTitle')}</h2>
        <p className="commercial-lead" data-capability="mobile-web">
          {t('commercial.media.galleryIntro')}
        </p>
        <ul className="commercial-gallery">
          {shots.map((shot) => (
            <li key={`${shot.id}-${shot.viewport}`} data-viewport={shot.viewport}>
              <figure>
                <ShotPicture
                  shot={shot}
                  alt={t(`commercial.media.shots.${shot.id}.alt`)}
                  sizes={
                    shot.viewport === 'mobile'
                      ? '(min-width: 960px) 20vw, 60vw'
                      : '(min-width: 960px) 44vw, 92vw'
                  }
                />
                <figcaption>
                  <b>{t(`commercial.media.shots.${shot.id}.title`)}</b>
                  <span>{t(`commercial.media.${shot.viewport}`)}</span>
                </figcaption>
              </figure>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
