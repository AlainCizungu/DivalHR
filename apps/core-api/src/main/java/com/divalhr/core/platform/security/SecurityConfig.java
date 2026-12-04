package com.divalhr.core.platform.security;

import com.divalhr.core.platform.idempotency.IdempotencyKeys;
import com.divalhr.core.platform.web.CorrelationId;
import com.divalhr.core.platform.web.CorsProperties;
import java.util.List;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.web.cors.CorsConfiguration;
import org.springframework.web.cors.CorsConfigurationSource;
import org.springframework.web.cors.UrlBasedCorsConfigurationSource;

/**
 * Deny-by-default HTTP security. Only the public status endpoint, the two anonymous invitation
 * endpoints (their own chain, without token processing) and (when enabled for development and
 * contract verification) the generated API description are anonymous.
 */
@Configuration
@EnableMethodSecurity
public class SecurityConfig {

  /** Anonymous, browser-callable endpoints. Keep this list minimal. */
  static final String[] PUBLIC_PATHS = {"/api/v1/system/status", "/v3/api-docs", "/v3/api-docs/**"};

  /**
   * Health probes for the container runtime. Served only on the internal management port (not
   * published), with details hidden.
   */
  static final String[] PROBE_PATHS = {"/actuator/health", "/actuator/health/**"};

  /** Anonymous invitation endpoints (MVP-010); POST only, served by {@link #publicSecurity}. */
  static final String[] PUBLIC_INVITATION_PATHS = {
    "/api/v1/public/invitations/inspect", "/api/v1/public/invitations/accept"
  };

  /**
   * The WhatsApp provider callback door (MVP-111): GET verification and signed POST status
   * callbacks. It authenticates the provider by signature, not a user, and is served by {@link
   * #publicSecurity}.
   */
  static final String PUBLIC_MESSAGING_CALLBACK = "/api/v1/public/messaging/whatsapp/callback";

  /**
   * The controlled synthetic partner's signed review-status callback (MVP-120B): POST only. It
   * authenticates the partner by a dedicated HMAC signature, not a user, and is served by {@link
   * #publicSecurity}.
   */
  static final String PUBLIC_PARTNER_CALLBACK = "/api/v1/public/partners/synthetic-test/callbacks";

  /**
   * MVP-120D: the one exact anonymous partner-application submission route (POST only). The
   * platform review routes under {@code /api/v1/platform/partner-applications} are never public.
   */
  static final String PUBLIC_PARTNER_APPLICATION = "/api/v1/public/partner-applications";

  /**
   * LAUNCH-003: the anonymous evaluation request. It is the only commercial-intake route in the
   * public allowlist and creates no tenant, account, invitation or access.
   */
  static final String PUBLIC_EVALUATION_REQUEST = "/api/v1/public/evaluation-requests";

  /**
   * Anonymous {@code /api/v1/public/**} endpoints ({@code x-divalhr-scope: public}). This chain has
   * no resource server: access tokens are neither required nor read, so a bearer token can never
   * change what these endpoints return. Everything else under the prefix is denied.
   *
   * @param http security builder
   * @return the chain
   * @throws Exception on configuration error
   */
  @Bean
  @Order(1)
  SecurityFilterChain publicSecurity(HttpSecurity http) throws Exception {
    http.securityMatcher("/api/v1/public/**")
        .csrf(csrf -> csrf.disable()) // No cookies or sessions: nothing to forge.
        .cors(Customizer.withDefaults())
        .sessionManagement(
            session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
        .requestCache(cache -> cache.disable())
        .anonymous(Customizer.withDefaults())
        .authorizeHttpRequests(
            auth ->
                auth.requestMatchers(HttpMethod.OPTIONS, "/**")
                    .permitAll()
                    .requestMatchers(HttpMethod.POST, PUBLIC_INVITATION_PATHS)
                    .permitAll()
                    .requestMatchers(HttpMethod.GET, PUBLIC_MESSAGING_CALLBACK)
                    .permitAll()
                    .requestMatchers(HttpMethod.POST, PUBLIC_MESSAGING_CALLBACK)
                    .permitAll()
                    .requestMatchers(HttpMethod.POST, PUBLIC_PARTNER_CALLBACK)
                    .permitAll()
                    .requestMatchers(HttpMethod.POST, PUBLIC_PARTNER_APPLICATION)
                    .permitAll()
                    .requestMatchers(HttpMethod.POST, PUBLIC_EVALUATION_REQUEST)
                    .permitAll()
                    .anyRequest()
                    .denyAll())
        .exceptionHandling(
            errors ->
                errors
                    .authenticationEntryPoint(ProblemAuthenticationHandlers.entryPoint())
                    .accessDeniedHandler(ProblemAuthenticationHandlers.accessDeniedHandler()));
    return http.build();
  }

  @Bean
  SecurityFilterChain apiSecurity(HttpSecurity http, JwtAuthenticationConverter converter)
      throws Exception {
    http.csrf(csrf -> csrf.disable()) // Stateless bearer-token API; no cookies are accepted.
        .cors(Customizer.withDefaults())
        .sessionManagement(
            session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
        .authorizeHttpRequests(
            auth ->
                auth.requestMatchers(HttpMethod.OPTIONS, "/**")
                    .permitAll()
                    .requestMatchers(HttpMethod.GET, PUBLIC_PATHS)
                    .permitAll()
                    .requestMatchers(HttpMethod.GET, PROBE_PATHS)
                    .permitAll()
                    .anyRequest()
                    .authenticated())
        .oauth2ResourceServer(
            oauth2 ->
                oauth2
                    .jwt(jwt -> jwt.jwtAuthenticationConverter(converter))
                    .authenticationEntryPoint(ProblemAuthenticationHandlers.entryPoint())
                    .accessDeniedHandler(ProblemAuthenticationHandlers.accessDeniedHandler()))
        .exceptionHandling(
            errors ->
                errors
                    .authenticationEntryPoint(ProblemAuthenticationHandlers.entryPoint())
                    .accessDeniedHandler(ProblemAuthenticationHandlers.accessDeniedHandler()));
    return http.build();
  }

  @Bean
  JwtDecoder jwtDecoder(SecurityProperties properties) {
    NimbusJwtDecoder decoder = NimbusJwtDecoder.withJwkSetUri(properties.jwkSetUri()).build();
    decoder.setJwtValidator(DivalJwtValidators.create(properties));
    return decoder;
  }

  @Bean
  JwtAuthenticationConverter jwtAuthenticationConverter() {
    JwtAuthenticationConverter converter = new JwtAuthenticationConverter();
    converter.setJwtGrantedAuthoritiesConverter(new KeycloakRealmRoleConverter());
    return converter;
  }

  @Bean
  CorsConfigurationSource corsConfigurationSource(CorsProperties properties) {
    CorsConfiguration config = new CorsConfiguration();
    config.setAllowedOrigins(properties.allowedOrigins());
    config.setAllowedMethods(List.of("GET", "POST", "PUT", "PATCH", "DELETE"));
    config.setAllowedHeaders(
        List.of(
            "Authorization",
            "Content-Type",
            "Accept-Language",
            CorrelationId.HEADER,
            IdempotencyKeys.HEADER,
            // MVP-081: the receipt upload carries its expected version and display name in
            // headers (the body is the raw file), so a browser preflight must allow them.
            "X-Expected-Version",
            "X-Receipt-File-Name"));
    config.setExposedHeaders(
        List.of(CorrelationId.HEADER, IdempotencyKeys.REPLAYED_HEADER, HttpHeaders.RETRY_AFTER));
    // Bearer tokens travel in the Authorization header; browser credentials are never needed.
    config.setAllowCredentials(false);
    config.setMaxAge(600L);
    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/api/**", config);
    return source;
  }
}
