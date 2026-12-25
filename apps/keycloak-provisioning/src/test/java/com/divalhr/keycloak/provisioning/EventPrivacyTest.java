package com.divalhr.keycloak.provisioning;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Map;
import java.util.function.Predicate;
import org.junit.jupiter.api.Test;

class EventPrivacyTest {

  private static final byte[] KEY = keyOf(1);
  private static final Predicate<String> KNOWN_CLIENTS =
      id -> id.equals("divalhr-web") || id.equals("admin-cli");
  private static final String CANARY = "canary.person@example.test";

  /** A fixed 32-byte test key built from a seed; not a literal that looks like a secret. */
  private static byte[] keyOf(int seed) {
    byte[] bytes = new byte[32];
    for (int i = 0; i < bytes.length; i++) {
      bytes[i] = (byte) (seed * 31 + i);
    }
    return bytes;
  }

  @Test
  void anIpv4AddressBecomesItsSlash24() {
    assertThat(EventPrivacy.network("203.0.113.77")).isEqualTo("203.0.113.0/24");
    assertThat(EventPrivacy.network(" 10.1.2.3 ")).isEqualTo("10.1.2.0/24");
    assertThat(EventPrivacy.network("::ffff:198.51.100.9")).isEqualTo("198.51.100.0/24");
  }

  @Test
  void anIpv6AddressBecomesItsSlash48() {
    assertThat(EventPrivacy.network("2001:db8:1:2:3:4:5:6")).isEqualTo("2001:db8:1::/48");
    assertThat(EventPrivacy.network("2001:DB8::1")).isEqualTo("2001:db8:0::/48");
    assertThat(EventPrivacy.network("::1")).isEqualTo("0:0:0::/48");
  }

  @Test
  void anythingElseIsUnknown() {
    for (String bad :
        new String[] {
          null, "", "not an address", "999.1.1.1", "1.2.3", "1::2::3", "fe80::1%eth0", "a@b.c"
        }) {
      assertThat(EventPrivacy.network(bad)).isEqualTo("unknown");
    }
  }

  @Test
  void theReferenceIsStablePerKeyAndDiffersAcrossKeysAndAddresses() {
    EventPrivacy one = new EventPrivacy(KEY);
    EventPrivacy same = new EventPrivacy(KEY);
    EventPrivacy other = new EventPrivacy(keyOf(2));
    assertThat(one.reference("203.0.113.77")).hasSize(12).matches("[0-9a-f]{12}");
    assertThat(one.reference("203.0.113.77")).isEqualTo(same.reference("203.0.113.77"));
    assertThat(one.reference("203.0.113.77")).isNotEqualTo(one.reference("203.0.113.78"));
    assertThat(one.reference("203.0.113.77")).isNotEqualTo(other.reference("203.0.113.77"));
    assertThat(one.reference(null)).isEqualTo("none");
    assertThat(new EventPrivacy().reference("203.0.113.77"))
        .isNotEqualTo(one.reference("203.0.113.77"));
  }

  @Test
  void tokensCannotForgeOrSplitALine() {
    assertThat(EventPrivacy.token("bad<script>client")).isEqualTo("bad?script?client");
    assertThat(EventPrivacy.token("a\nINFO fake=\"1\"")).doesNotContain("\n").doesNotContain("\"");
    assertThat(EventPrivacy.token("x".repeat(200))).hasSize(64);
    assertThat(EventPrivacy.token(null)).isEqualTo("none");
    assertThat(EventPrivacy.token("")).isEqualTo("none");
  }

  @Test
  void failuresAndLockoutsAreAlertsAndCredentialChangesAreLoggedQuietly() {
    assertThat(EventPrivacy.isAlert("LOGIN_ERROR", "invalid_user_credentials")).isTrue();
    assertThat(EventPrivacy.isAlert("RESET_PASSWORD_ERROR", null)).isTrue();
    assertThat(EventPrivacy.isAlert("USER_DISABLED_BY_TEMPORARY_LOCKOUT", null)).isTrue();
    assertThat(EventPrivacy.isAlert("LOGIN", "something")).isTrue();
    assertThat(EventPrivacy.isAlert("UPDATE_TOTP", null)).isFalse();
    assertThat(EventPrivacy.isLogged("UPDATE_TOTP", null)).isTrue();
    assertThat(EventPrivacy.isLogged("REMOVE_CREDENTIAL", null)).isTrue();
    assertThat(EventPrivacy.isLogged("LOGIN", null)).isFalse();
    assertThat(EventPrivacy.isLogged("CODE_TO_TOKEN", null)).isFalse();
    assertThat(EventPrivacy.isLogged(null, null)).isFalse();
  }

  @Test
  void aUserEventLineNeverCarriesAnAddressAnEmailOrACode() {
    EventPrivacy privacy = new EventPrivacy(KEY);
    String line =
        privacy.userEvent(
            "LOGIN_ERROR",
            "divalhr-test",
            "divalhr-web",
            "6d0e7f3a-5b1c-4e2a-9f10-0000000000e1",
            "203.0.113.77",
            "invalid_user_credentials",
            Map.of(
                "username", "jane.doe@example.test",
                "email", "jane.doe@example.test",
                "code_id", "c0de-1d",
                "redirect_uri", "https://app.example.test/callback?token=s3cret",
                "selected_credential_id", "cred-1",
                "auth_method", "openid-connect",
                "auth_type", "code"),
            KNOWN_CLIENTS);
    assertThat(line)
        .contains("type=\"LOGIN_ERROR\"", "realm=\"divalhr-test\"", "clientId=\"divalhr-web\"")
        .contains("error=\"invalid_user_credentials\"", "ipNetwork=\"203.0.113.0/24\"")
        .contains("ipRef=\"" + privacy.reference("203.0.113.77") + "\"", "secondFactor=\"true\"")
        .contains("auth_method=\"openid-connect\"", "auth_type=\"code\"")
        .doesNotContain("jane", "example.test", "203.0.113.77", "c0de", "s3cret", "cred-1", "\n");
  }

  @Test
  void anAnonymousFailureHasNoUserAndStillHasANetwork() {
    String line =
        new EventPrivacy(KEY)
            .userEvent("LOGIN_ERROR", "r", null, null, null, "user_not_found", null, KNOWN_CLIENTS);
    assertThat(line)
        .contains("userId=\"none\"", "clientId=\"none\"", "ipNetwork=\"unknown\"", "ipRef=\"none\"")
        .doesNotContain("secondFactor");
  }

  @Test
  void anAdminEventLineHasNoPathOrRepresentation() {
    String line =
        new EventPrivacy(KEY)
            .adminEvent(
                "DELETE",
                "USER_CREDENTIAL",
                "divalhr-test",
                "admin-cli",
                "6d0e7f3a-5b1c-4e2a-9f10-0000000000e2",
                "2001:db8:1::5",
                null,
                KNOWN_CLIENTS);
    assertThat(line)
        .contains("adminOperation=\"DELETE\"", "resourceType=\"USER_CREDENTIAL\"")
        .contains("ipNetwork=\"2001:db8:1::/48\"")
        .doesNotContain("2001:db8:1::5");
  }

  @Test
  void sensitiveCanariesInEveryPermittedFieldAreNeverLogged() {
    String line =
        new EventPrivacy(KEY)
            .userEvent(
                "LOGIN_ERROR",
                "divalhr-test",
                CANARY,
                CANARY,
                "203.0.113.77",
                CANARY,
                Map.of(
                    "auth_method", CANARY,
                    "auth_type", CANARY,
                    "grant_type", CANARY,
                    "response_type", CANARY,
                    "response_mode", CANARY),
                KNOWN_CLIENTS);
    assertThat(line)
        .doesNotContain("canary", "person", "example.test", "@")
        .contains("clientId=\"unknown\"", "error=\"other\"", "userId=\"other\"")
        .contains("auth_method=\"other\"", "auth_type=\"other\"", "grant_type=\"other\"")
        .contains("response_type=\"other\"", "response_mode=\"other\"");
  }

  @Test
  void aCanaryEventTypeOrAdminFieldIsReducedToAPlaceholder() {
    EventPrivacy privacy = new EventPrivacy(KEY);
    String user = privacy.userEvent(CANARY, "r", null, null, null, null, null, KNOWN_CLIENTS);
    String admin =
        privacy.adminEvent(
            CANARY, CANARY, "r", CANARY, CANARY, "203.0.113.77", CANARY, KNOWN_CLIENTS);
    assertThat(user).contains("type=\"other\"").doesNotContain("canary", "@");
    assertThat(admin)
        .contains("adminOperation=\"other\"", "resourceType=\"other\"", "clientId=\"unknown\"")
        .contains("userId=\"other\"", "error=\"other\"")
        .doesNotContain("canary", "@", "203.0.113.77");
  }

  @Test
  void aClientThatTheRealmLooksUpWithAnExceptionIsUnknown() {
    String line =
        new EventPrivacy(KEY)
            .userEvent(
                "LOGIN_ERROR",
                "r",
                "divalhr-web",
                null,
                null,
                "client_not_found",
                null,
                id -> {
                  throw new IllegalStateException("lookup failed");
                });
    assertThat(line).contains("clientId=\"unknown\"", "error=\"client_not_found\"");
  }

  @Test
  void onlyTheListedProtocolValuesAreKept() {
    assertThat(EventPrivacy.detailValue("response_type", "code")).isEqualTo("code");
    assertThat(EventPrivacy.detailValue("response_type", "code id_token"))
        .isEqualTo("code id_token");
    assertThat(EventPrivacy.detailValue("response_type", "code+token")).isEqualTo("code token");
    assertThat(EventPrivacy.detailValue("response_type", "code " + CANARY)).isEqualTo("other");
    assertThat(EventPrivacy.detailValue("response_type", "code  token")).isEqualTo("other");
    assertThat(EventPrivacy.detailValue("grant_type", "authorization_code"))
        .isEqualTo("authorization_code");
    assertThat(EventPrivacy.detailValue("grant_type", "Authorization_Code")).isEqualTo("other");
    assertThat(EventPrivacy.detailValue("response_mode", "form_post")).isEqualTo("form_post");
    assertThat(EventPrivacy.detailValue("auth_method", "ldap")).isEqualTo("other");
    assertThat(EventPrivacy.errorCode("user_not_found")).isEqualTo("user_not_found");
    assertThat(EventPrivacy.errorCode(null)).isEqualTo("none");
    assertThat(EventPrivacy.errorCode("user_not_found " + CANARY)).isEqualTo("other");
    assertThat(EventPrivacy.internalId("6d0e7f3a-5b1c-4e2a-9f10-0000000000e1"))
        .isEqualTo("6d0e7f3a-5b1c-4e2a-9f10-0000000000e1");
    assertThat(EventPrivacy.internalId("6D0E7F3A-5B1C-4E2A-9F10-0000000000E1")).isEqualTo("other");
    assertThat(EventPrivacy.internalId(CANARY)).isEqualTo("other");
  }
}
