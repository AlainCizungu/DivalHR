package com.divalhr.keycloak.provisioning;

import org.jboss.logging.Logger;
import org.keycloak.Config;
import org.keycloak.common.Version;
import org.keycloak.events.EventListenerProvider;
import org.keycloak.events.EventListenerProviderFactory;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;

/**
 * Registers {@code divalhr-security-events}, the realm event listener that replaces {@code
 * jboss-logging} (LAUNCH-003 event-log privacy). It takes no options and holds no secret. Start-up
 * fails on a Keycloak version other than the one the extension was built for, like the rest of the
 * extension.
 */
public final class SecurityEventListenerProviderFactory implements EventListenerProviderFactory {

  /** Provider ID: the name a realm lists in {@code eventsListeners}. */
  public static final String ID = "divalhr-security-events";

  /** The log category of the lines; separate from Keycloak's own {@code org.keycloak.events}. */
  public static final String CATEGORY = "divalhr.security.events";

  private SecurityEventListenerProvider provider;

  @Override
  public EventListenerProvider create(KeycloakSession session) {
    return provider;
  }

  @Override
  public void init(Config.Scope scope) {
    VersionGuard.require(VersionGuard.builtFor(), Version.VERSION);
    provider = new SecurityEventListenerProvider(Logger.getLogger(CATEGORY), new EventPrivacy());
  }

  @Override
  public void postInit(KeycloakSessionFactory factory) {
    // Nothing to do.
  }

  @Override
  public void close() {
    // Nothing to release.
  }

  @Override
  public String getId() {
    return ID;
  }
}
