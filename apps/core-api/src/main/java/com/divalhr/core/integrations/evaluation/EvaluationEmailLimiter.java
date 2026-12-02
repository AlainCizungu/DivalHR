package com.divalhr.core.integrations.evaluation;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Per-work-e-mail submission limit. It counts attempts by the keyed e-mail digest only and in
 * memory only: the digest is dropped at every window boundary and the raw address never reaches it.
 * It never consults stored requests, so a refusal says nothing about whether a visitor already
 * asked. In-process and per instance, like the other public limiters.
 */
@Component
public class EvaluationEmailLimiter {

  /** Window length. */
  static final Duration WINDOW = Duration.ofHours(1);

  /** Digests remembered per window before new ones are refused (memory safety). */
  static final int MAX_TRACKED = 10_000;

  private final Clock clock;
  private final int maxAttempts;
  private final Object lock = new Object();
  private final Map<String, Integer> attempts = new ConcurrentHashMap<>();
  private long windowIndex = Long.MIN_VALUE;

  /**
   * Creates the limiter.
   *
   * @param clock clock
   * @param maxAttempts attempts allowed per e-mail digest per hour (1 to 1,000; default 5)
   */
  @Autowired
  public EvaluationEmailLimiter(
      Clock clock,
      @Value("${divalhr.evaluation-request.email-attempts-per-hour:5}") int maxAttempts) {
    if (maxAttempts < 1 || maxAttempts > 1000) {
      throw new IllegalStateException(
          "divalhr.evaluation-request.email-attempts-per-hour must be 1..1000");
    }
    this.clock = clock;
    this.maxAttempts = maxAttempts;
  }

  /**
   * Counts one attempt.
   *
   * @param emailDigest keyed digest of the normalized e-mail
   * @return seconds until the window ends when the attempt is refused, or {@code 0} when allowed
   */
  public long acquire(String emailDigest) {
    Instant now = Instant.now(clock);
    long index = Math.floorDiv(now.toEpochMilli(), WINDOW.toMillis());
    synchronized (lock) {
      if (index != windowIndex) {
        windowIndex = index;
        attempts.clear();
      }
      if (!attempts.containsKey(emailDigest) && attempts.size() >= MAX_TRACKED) {
        return secondsLeft(index, now);
      }
      int total = attempts.merge(emailDigest, 1, Integer::sum);
      return total > maxAttempts ? secondsLeft(index, now) : 0;
    }
  }

  private static long secondsLeft(long index, Instant now) {
    long end = (index + 1) * WINDOW.toMillis();
    return Math.max(1, (end - now.toEpochMilli() + 999) / 1000);
  }
}
