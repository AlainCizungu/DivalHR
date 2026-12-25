package com.divalhr.keycloak.provisioning;

import org.jboss.logging.Logger;
import org.keycloak.events.Event;
import org.keycloak.events.EventListenerProvider;
import org.keycloak.events.admin.AdminEvent;

/**
 * Writes security-relevant Keycloak events to the log without personal data (see {@link
 * EventPrivacy}). Failures and lock-outs are WARN, credential changes and administrative actions
 * are INFO; every other event is ignored, as the stock listener ignored it at its default level.
 */
final class SecurityEventListenerProvider implements EventListenerProvider {

  private final Logger log;
  private final EventPrivacy privacy;

  SecurityEventListenerProvider(Logger log, EventPrivacy privacy) {
    this.log = log;
    this.privacy = privacy;
  }

  @Override
  public void onEvent(Event event) {
    String type = event.getType() == null ? null : event.getType().name();
    if (!EventPrivacy.isLogged(type, event.getError())) {
      return;
    }
    String line =
        privacy.userEvent(
            type,
            event.getRealmName(),
            event.getClientId(),
            event.getUserId(),
            event.getIpAddress(),
            event.getError(),
            event.getDetails());
    if (EventPrivacy.isAlert(type, event.getError())) {
      log.warn(line);
    } else {
      log.info(line);
    }
  }

  @Override
  public void onEvent(AdminEvent event, boolean includeRepresentation) {
    var auth = event.getAuthDetails();
    String line =
        privacy.adminEvent(
            event.getOperationType() == null ? null : event.getOperationType().name(),
            event.getResourceTypeAsString(),
            event.getRealmName(),
            auth == null ? null : auth.getClientId(),
            auth == null ? null : auth.getUserId(),
            auth == null ? null : auth.getIpAddress(),
            event.getError());
    if (event.getError() != null) {
      log.warn(line);
    } else {
      log.info(line);
    }
  }

  @Override
  public void close() {
    // Nothing to release.
  }
}
