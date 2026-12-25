package com.divalhr.keycloak.provisioning;

import java.util.function.Predicate;
import org.jboss.logging.Logger;
import org.keycloak.events.Event;
import org.keycloak.events.EventListenerProvider;
import org.keycloak.events.admin.AdminEvent;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;

/**
 * Writes security-relevant Keycloak events to the log without personal data (see {@link
 * EventPrivacy}). Failures and lock-outs are WARN, credential changes and administrative actions
 * are INFO; every other event is ignored, as the stock listener ignored it at its default level.
 */
final class SecurityEventListenerProvider implements EventListenerProvider {

  private final Logger log;
  private final EventPrivacy privacy;
  private final KeycloakSession session;

  SecurityEventListenerProvider(Logger log, EventPrivacy privacy, KeycloakSession session) {
    this.log = log;
    this.privacy = privacy;
    this.session = session;
  }

  /** Whether the realm with this internal ID has a client with this client ID. */
  private Predicate<String> clientsOf(String realmId) {
    return clientId -> {
      if (realmId == null || session == null) {
        return false;
      }
      RealmModel realm = session.realms().getRealm(realmId);
      return realm != null && realm.getClientByClientId(clientId) != null;
    };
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
            event.getDetails(),
            clientsOf(event.getRealmId()));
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
            event.getError(),
            clientsOf(auth == null ? null : auth.getRealmId()));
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
