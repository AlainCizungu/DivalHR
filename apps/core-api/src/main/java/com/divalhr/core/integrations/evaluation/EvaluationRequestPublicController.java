package com.divalhr.core.integrations.evaluation;

import com.divalhr.core.integrations.evaluation.EvaluationRequestBodies.Receipt;
import com.divalhr.core.integrations.evaluation.EvaluationRequestService.Outcome;
import com.divalhr.core.platform.idempotency.IdempotencyKeys;
import com.divalhr.core.platform.ratelimit.ClientAddressResolver;
import com.divalhr.core.platform.security.PublicOperation;
import com.divalhr.core.platform.web.CorrelationId;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.security.SecurityRequirements;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The anonymous evaluation request ({@code x-divalhr-scope: public}, LAUNCH-003). The body is read
 * as raw bytes (bounded to 8 KiB) and validated strictly; responses are {@code Cache-Control:
 * no-store}. A new request, a repeated request and a honeypot hit answer identically.
 */
@RestController
public class EvaluationRequestPublicController {

  /** Full public path. */
  public static final String PATH = "/api/v1/public/evaluation-requests";

  /** Largest accepted body. */
  static final int MAX_BYTES = 8 * 1024;

  private static final String CACHE_CONTROL = "no-store";

  private final EvaluationRequestService requests;
  private final ClientAddressResolver clients;
  private final JsonMapper json;

  /**
   * Creates the controller.
   *
   * @param requests request service
   * @param clients client address resolver (rate-limit key only)
   * @param json JSON mapper
   */
  public EvaluationRequestPublicController(
      EvaluationRequestService requests, ClientAddressResolver clients, JsonMapper json) {
    this.requests = requests;
    this.clients = clients;
    this.json = json;
  }

  /**
   * Submits an evaluation request.
   *
   * @param idempotencyKey required idempotency key
   * @param servletRequest current request (the raw body is read here, bounded)
   * @return the safe receipt
   */
  @Operation(
      operationId = "submitEvaluationRequest",
      requestBody =
          @io.swagger.v3.oas.annotations.parameters.RequestBody(
              required = true,
              content =
                  @io.swagger.v3.oas.annotations.media.Content(
                      mediaType = "application/json",
                      schema =
                          @io.swagger.v3.oas.annotations.media.Schema(
                              implementation = EvaluationRequestBodies.Submission.class))))
  @SecurityRequirements
  @PostMapping(path = PATH)
  @ResponseStatus(HttpStatus.CREATED)
  @PublicOperation(operation = "evaluation-request.submit")
  public ResponseEntity<Receipt> submit(
      @RequestHeader(name = IdempotencyKeys.HEADER, required = false) String idempotencyKey,
      @Parameter(hidden = true) HttpServletRequest servletRequest) {
    if (!requests.available()) {
      return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
          .header(HttpHeaders.CACHE_CONTROL, CACHE_CONTROL)
          .build();
    }
    requests.admit(clients.resolve(servletRequest));
    JsonNode body = EvaluationBodyReader.read(servletRequest, json, MAX_BYTES);
    Outcome outcome;
    try {
      outcome =
          requests.submit(
              idempotencyKey,
              body,
              String.valueOf(servletRequest.getAttribute(CorrelationId.REQUEST_ATTRIBUTE)));
    } catch (EvaluationRequestService.Busy busy) {
      return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
          .header(HttpHeaders.CACHE_CONTROL, CACHE_CONTROL)
          .header(HttpHeaders.RETRY_AFTER, "1")
          .build();
    }
    ResponseEntity.BodyBuilder response =
        ResponseEntity.status(HttpStatus.CREATED).header(HttpHeaders.CACHE_CONTROL, CACHE_CONTROL);
    if (outcome.replayed()) {
      response.header(IdempotencyKeys.REPLAYED_HEADER, "true");
    }
    return response.body(outcome.receipt());
  }
}
