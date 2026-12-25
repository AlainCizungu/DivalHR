// LAUNCH-003 (event-log privacy): the other half of the log check. hygiene.ts proves that no
// sensitive value is in a captured log; this proves the security events ARE there, so a listener
// that was silently not loaded cannot pass as "private". Runs under plain Node on the captured
// compose log after the browser suite:
//
//   node apps/web/e2e/log-emission.ts <compose.log>
//
// It requires, from the real Keycloak, WARN lines of the `divalhr.security.events` category for
//   * a failed sign-in of an unknown user (LOGIN_ERROR, user_not_found),
//   * a failed password-reset request (RESET_PASSWORD_ERROR),
//   * a request naming an unknown client (clientId logged as the placeholder `unknown`),
// every such line to have exactly the allow-listed fields in the allowed shapes, a network of the
// form a.b.c.0/24 or x:y:z::/48, and none from Keycloak's stock `org.keycloak.events` listener.
// It prints counts and names only, never a line.
import { readFileSync } from 'node:fs';

const CATEGORY = 'divalhr.security.events';
const STOCK = /org\.keycloak\.events/u;
const FIELDS: Record<string, RegExp | undefined> = {
  type: /^[A-Z][A-Z0-9_]*$/u,
  adminOperation: /^[A-Z][A-Z0-9_]*$/u,
  resourceType: /^[A-Z][A-Z0-9_]*$/u,
  realm: /^[A-Za-z0-9._:/?-]{1,64}$/u,
  clientId: /^[A-Za-z0-9._:/?-]{1,64}$/u,
  error: /^[a-z_]+$/u,
  userId: /^(?:none|other|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u,
  ipNetwork:
    /^(?:unknown|\d{1,3}\.\d{1,3}\.\d{1,3}\.0\/24|[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){2}::\/48)$/u,
  ipRef: /^(?:none|[0-9a-f]{12})$/u,
  secondFactor: /^true$/u,
  auth_method: /^(?:openid-connect|saml|docker-v2|other)$/u,
  auth_type: /^(?:code|implicit|hybrid|client-credentials|other)$/u,
  grant_type: /^(?:[a-z_:.-]+|other)$/u,
  response_type: /^(?:code|token|id_token|none|other)(?: (?:code|token|id_token|none))*$/u,
  response_mode:
    /^(?:query|fragment|form_post|query\.jwt|fragment\.jwt|form_post\.jwt|jwt|other)$/u,
};
const PAIR = /([A-Za-z_]+)="([^"]*)"/gu;

export interface EmissionResult {
  failures: string[];
  lines: number;
}

/** The emission findings of one captured log; names and counts only. */
export function checkEmission(log: string): EmissionResult {
  const failures: string[] = [];
  const events = log.split('\n').filter((line) => line.includes(`[${CATEGORY}]`));
  let userNotFound = 0;
  let resetError = 0;
  let unknownClient = 0;
  for (const line of events) {
    const fields = new Map<string, string>();
    for (const match of line.matchAll(PAIR)) fields.set(match[1], match[2]);
    for (const [name, value] of fields) {
      const shape = FIELDS[name];
      if (!shape) failures.push(`unexpected field ${name}`);
      else if (!shape.test(value)) failures.push(`field ${name} has an unexpected shape`);
    }
    if (!/\bWARN\b/u.test(line) && fields.get('error') && fields.get('error') !== 'none') {
      failures.push('an error event below WARN');
    }
    if (fields.get('type') === 'LOGIN_ERROR' && fields.get('error') === 'user_not_found') {
      userNotFound++;
    }
    if (fields.get('type') === 'RESET_PASSWORD_ERROR') resetError++;
    if (fields.get('clientId') === 'unknown') unknownClient++;
  }
  if (userNotFound === 0) failures.push('no LOGIN_ERROR user_not_found event was logged');
  if (resetError === 0) failures.push('no RESET_PASSWORD_ERROR event was logged');
  if (unknownClient === 0) failures.push('no event with the unknown-client placeholder was logged');
  if (log.split('\n').some((line) => STOCK.test(line) && /\bevents?\b.*type=/u.test(line))) {
    failures.push("Keycloak's stock event listener is still writing");
  }
  return { failures: [...new Set(failures)], lines: events.length };
}

function main(argv: string[]): number {
  const [file] = argv;
  if (!file) {
    console.error('usage: log-emission.ts <compose.log>');
    return 2;
  }
  const { failures, lines } = checkEmission(readFileSync(file, 'utf8'));
  for (const failure of failures) console.log(`FAIL log-emission: ${failure}`);
  if (failures.length === 0) console.log(`PASS log-emission: ${lines} security event lines`);
  return failures.length === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = main(process.argv.slice(2));
