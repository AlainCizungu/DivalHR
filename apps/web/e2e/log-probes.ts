// LAUNCH-003 follow-up (launch gate): SYNTHETIC values that log-privacy.spec.ts sends through the
// real stack and that must never appear in any service log. They are deliberately distinctive, so a
// match in a log is a leak and not a coincidence. hygiene.ts scans captured logs for them.
export const LOG_PROBES = {
  contactName: 'Logprobe Sentinel Person',
  workEmail: 'logprobe-sentinel@example.test',
  organization: 'Logprobe Sentinel Organization',
  message: 'LOGPROBE-MESSAGE-7f3a9c41',
  wrongPassword: 'LogProbe-Wrong-Password-7f3a9c41',
  // The address a failed sign-in and a password-reset request name (Keycloak must not log it).
  unknownUser: 'logprobe.unknown.user@example.test',
  resetAddress: 'logprobe.reset.unknown@example.test',
  // Request-derived identifiers sent in fields the event log does record (client, protocol values).
  clientCanary: 'logprobe-client-7f3a9c41',
  protocolCanary: 'logprobe-protocol-7f3a9c41',
} as const;
