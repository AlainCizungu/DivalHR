package com.divalhr.keycloak.provisioning;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * What a Keycloak security log line may say about a person (LAUNCH-003 event-log privacy). The
 * stock {@code jboss-logging} listener writes the attempted e-mail address, the exact client IP
 * address and the authorization code ID of every failed sign-in or reset. This class is the
 * allow-list behind {@link SecurityEventListenerProvider}: it keeps what security monitoring needs
 * (what happened, in which realm and client, the error, the internal user ID when one is known, a
 * coarse network and a reference that tells two requests of one client apart) and never an e-mail
 * address, a user name, a full IP address, a code or a token.
 *
 * <p>The IP reference is a keyed hash whose random key lives only in this process: it correlates
 * requests of one client while the server runs (brute-force and spraying patterns) and cannot be
 * reversed or joined to anything after a restart. No secret is configured or stored.
 */
public final class EventPrivacy {

  /** Event detail keys that may be logged: protocol facts, never identifiers of a person. */
  static final Set<String> DETAIL_ALLOW_LIST =
      Set.of("auth_method", "auth_type", "grant_type", "response_type", "response_mode");

  /** Non-error events worth an INFO line: changes to a person's credentials. */
  static final Set<String> CREDENTIAL_EVENTS =
      Set.of(
          "RESET_PASSWORD", "UPDATE_PASSWORD", "UPDATE_TOTP", "REMOVE_TOTP", "REMOVE_CREDENTIAL");

  private static final Pattern IPV4 =
      Pattern.compile("(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})");
  private static final Pattern IPV6 = Pattern.compile("[0-9a-fA-F:.]{2,45}");
  private static final Pattern UNSAFE = Pattern.compile("[^A-Za-z0-9._:/-]");
  private static final int MAX_VALUE = 64;
  private static final int REF_BYTES = 6;

  private static final SecureRandom RANDOM = new SecureRandom();

  private final byte[] key;

  /** A fresh process-local key: references are stable while the server runs, never after. */
  public EventPrivacy() {
    byte[] random = new byte[32];
    RANDOM.nextBytes(random);
    this.key = random;
  }

  /** For tests: a fixed key. */
  EventPrivacy(byte[] fixedKey) {
    this.key = fixedKey.clone();
  }

  /**
   * The coarse network of an address: the /24 of an IPv4 address, the /48 of an IPv6 address, or
   * {@code unknown}. Never the address itself.
   *
   * @param address a textual IP address, possibly null
   * @return the network, e.g. {@code 203.0.113.0/24}
   */
  public static String network(String address) {
    if (address == null) {
      return "unknown";
    }
    String text = address.trim();
    if (text.regionMatches(true, 0, "::ffff:", 0, 7) && IPV4.matcher(text.substring(7)).matches()) {
      text = text.substring(7);
    }
    var v4 = IPV4.matcher(text);
    if (v4.matches()) {
      for (int group = 1; group <= 4; group++) {
        if (Integer.parseInt(v4.group(group)) > 255) {
          return "unknown";
        }
      }
      return v4.group(1) + "." + v4.group(2) + "." + v4.group(3) + ".0/24";
    }
    if (text.indexOf(':') >= 0 && IPV6.matcher(text).matches()) {
      return network6(text);
    }
    return "unknown";
  }

  private static String network6(String text) {
    String zone = text.indexOf('%') >= 0 ? text.substring(0, text.indexOf('%')) : text;
    String[] halves = zone.split("::", -1);
    if (halves.length > 2) {
      return "unknown";
    }
    String[] head = halves[0].isEmpty() ? new String[0] : halves[0].split(":", -1);
    String[] tail =
        halves.length == 2 && !halves[1].isEmpty() ? halves[1].split(":", -1) : new String[0];
    int present = head.length + tail.length;
    if (halves.length == 1 ? present != 8 : present > 7) {
      return "unknown";
    }
    String[] groups = new String[8];
    java.util.Arrays.fill(groups, "0");
    System.arraycopy(head, 0, groups, 0, head.length);
    System.arraycopy(tail, 0, groups, 8 - tail.length, tail.length);
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < 3; i++) {
      if (!groups[i].matches("[0-9a-fA-F]{1,4}")) {
        return "unknown";
      }
      out.append(Integer.toHexString(Integer.parseInt(groups[i], 16))).append(':');
    }
    return out.append(":/48").toString();
  }

  /**
   * A reference that is equal for equal addresses within this process and says nothing else.
   *
   * @param address a textual IP address, possibly null
   * @return twelve hex characters, or {@code none}
   */
  public String reference(String address) {
    if (address == null || address.isBlank()) {
      return "none";
    }
    try {
      Mac mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(key, "HmacSHA256"));
      byte[] digest =
          mac.doFinal(address.trim().toLowerCase(Locale.ROOT).getBytes(StandardCharsets.UTF_8));
      return HexFormat.of().formatHex(digest, 0, REF_BYTES);
    } catch (GeneralSecurityException unavailable) {
      throw new IllegalStateException("HmacSHA256 is unavailable", unavailable);
    }
  }

  /**
   * A value that cannot forge or split a log line: only {@code A-Za-z0-9._:/-}, at most 64
   * characters, anything else replaced by {@code ?}.
   *
   * @param value any text, possibly null
   * @return a log-safe token, or {@code none}
   */
  public static String token(String value) {
    if (value == null || value.isEmpty()) {
      return "none";
    }
    String cut = value.length() > MAX_VALUE ? value.substring(0, MAX_VALUE) : value;
    return UNSAFE.matcher(cut).replaceAll("?");
  }

  /** True for the events that signal a failure or a lock-out. */
  public static boolean isAlert(String type, String error) {
    return error != null
        || (type != null && (type.endsWith("_ERROR") || type.startsWith("USER_DISABLED_BY")));
  }

  /** True when this event type is logged at all. */
  public static boolean isLogged(String type, String error) {
    return isAlert(type, error) || (type != null && CREDENTIAL_EVENTS.contains(type));
  }

  /**
   * One privacy-safe line for a user event.
   *
   * @param type event type name
   * @param realmName realm name (not a person)
   * @param clientId client ID as the request named it
   * @param userId internal user ID when one is known
   * @param ipAddress the client address
   * @param error error code, if any
   * @param details the event details; only {@link #DETAIL_ALLOW_LIST} keys are read, plus the
   *     presence of {@code selected_credential_id}
   * @return the line without a level or timestamp
   */
  public String userEvent(
      String type,
      String realmName,
      String clientId,
      String userId,
      String ipAddress,
      String error,
      Map<String, String> details) {
    StringBuilder line = new StringBuilder(160);
    pair(line, "type", token(type));
    pair(line, "realm", token(realmName));
    pair(line, "clientId", token(clientId));
    pair(line, "error", token(error));
    pair(line, "userId", token(userId));
    pair(line, "ipNetwork", network(ipAddress));
    pair(line, "ipRef", reference(ipAddress));
    if (details != null) {
      // Monitoring tells a wrong one-time code from a wrong password; the credential's ID stays
      // out.
      String selected = details.get("selected_credential_id");
      if (selected != null && !selected.isBlank()) {
        pair(line, "secondFactor", "true");
      }
      for (String name : DETAIL_ALLOW_LIST.stream().sorted().toList()) {
        String value = details.get(name);
        if (value != null) {
          pair(line, name, token(value));
        }
      }
    }
    return line.toString().trim();
  }

  /**
   * One privacy-safe line for an administrative event: what was done to which kind of resource and
   * by which client, never the resource path or the representation.
   *
   * @param operation operation type name
   * @param resourceType resource type name
   * @param realmName realm name
   * @param authClientId the client that acted
   * @param authUserId the internal ID of the acting user, if any
   * @param ipAddress the actor's address
   * @param error error code, if any
   * @return the line without a level or timestamp
   */
  public String adminEvent(
      String operation,
      String resourceType,
      String realmName,
      String authClientId,
      String authUserId,
      String ipAddress,
      String error) {
    StringBuilder line = new StringBuilder(160);
    pair(line, "adminOperation", token(operation));
    pair(line, "resourceType", token(resourceType));
    pair(line, "realm", token(realmName));
    pair(line, "clientId", token(authClientId));
    pair(line, "userId", token(authUserId));
    pair(line, "error", token(error));
    pair(line, "ipNetwork", network(ipAddress));
    pair(line, "ipRef", reference(ipAddress));
    return line.toString().trim();
  }

  private static void pair(StringBuilder line, String name, String value) {
    line.append(name).append("=\"").append(value).append("\" ");
  }
}
