package com.divalhr.keycloak.provisioning;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Map;
import org.junit.jupiter.api.Test;

class EventPrivacyTest {

  private static final byte[] KEY = keyOf(1);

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
                "auth_type", "code"));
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
            .userEvent("LOGIN_ERROR", "r", null, null, null, "user_not_found", null);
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
                "u-1",
                "2001:db8:1::5",
                null);
    assertThat(line)
        .contains("adminOperation=\"DELETE\"", "resourceType=\"USER_CREDENTIAL\"")
        .contains("ipNetwork=\"2001:db8:1::/48\"")
        .doesNotContain("2001:db8:1::5");
  }
}
