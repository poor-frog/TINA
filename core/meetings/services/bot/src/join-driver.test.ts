/**
 * join-driver seam (G1) — a TYPED `AdmissionError` outcome must map to the right `JoinOutcome`, so a
 * host DENIAL is recorded as a PERMANENT `rejected` (→ `awaiting_admission_rejected`), not collapsed
 * into a TRANSIENT, RETRIED `join_failure`. Regression for the wasted-respawn-on-denial bug: before the
 * fix the admission wait's throw fell through to the orchestrator's blanket `join_failure` catch, and
 * `lifecycle/retry.py` re-spawned a bot that was actually denied.
 *
 * Run: tsx src/join-driver.test.ts
 */
import { AdmissionError, AuthSessionError, TeamsJoinRedirectError, TEAMS_AUTH_REDIRECT } from '@tina/join';
import { admissionOutcomeToJoinOutcome, createBrowserJoinDriver } from './join-driver.js';
import type { Invocation } from './config.js';
import type { JoinTracer } from './join-trace.js';
import type { JoinOutcome } from './ports.js';

let passed = 0, failed = 0;
const check = (name: string, cond: boolean) => {
  if (cond) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name}`); failed++; }
};

// JoinOutcomes the orchestrator (OUTCOME_FAIL) + retry.py treat as PERMANENT (no retry):
// 'rejected' → awaiting_admission_rejected. Transient (retried): 'timeout' → awaiting_admission_timeout,
// 'error'/'blocked' → join_failure.
const PERMANENT_OUTCOMES = new Set<JoinOutcome>(['rejected', 'auth_missing']);

console.log('\n=== join-driver: AdmissionError outcome → JoinOutcome (G1) ===');

check('denial → rejected (permanent, not retried)', admissionOutcomeToJoinOutcome('denial') === 'rejected');
check('lobby_timeout → timeout (transient retry)', admissionOutcomeToJoinOutcome('lobby_timeout') === 'timeout');
check('join_failure → error', admissionOutcomeToJoinOutcome('join_failure') === 'error');

// The bug, end to end at the boundary: a real AdmissionError('denial') must NOT surface transient.
const denial = new AdmissionError('denial', 'Bot admission was rejected by meeting admin');
const mapped = admissionOutcomeToJoinOutcome(denial.outcome);
check('AdmissionError("denial").outcome maps to rejected', mapped === 'rejected');
check('a denial is PERMANENT (not a retried join_failure)', PERMANENT_OUTCOMES.has(mapped));
check('a denial does NOT map to the transient/retried classes', mapped !== 'error' && mapped !== 'timeout');

// A signed-out profile in authenticated mode: AuthSessionError IS an AdmissionError (the driver's
// single `instanceof` catch maps it — no re-raise → no blanket transient join_failure), and its
// typed outcome maps to the PERMANENT `auth_missing` (→ auth_session_missing, never re-spawned).
check('auth_session_missing → auth_missing', admissionOutcomeToJoinOutcome('auth_session_missing') === 'auth_missing');
const authErr = new AuthSessionError('Browser profile signed out — cannot authenticate with Google.');
check('AuthSessionError instanceof AdmissionError (driver catches, does not re-raise)', authErr instanceof AdmissionError);
const authMapped = admissionOutcomeToJoinOutcome(authErr.outcome);
check('AuthSessionError.outcome maps to auth_missing', authMapped === 'auth_missing');
check('a missing auth session is PERMANENT (not a retried join_failure)', PERMANENT_OUTCOMES.has(authMapped));
check('auth failure does NOT map to the transient/retried classes', authMapped !== 'error' && authMapped !== 'timeout');

// The Teams sign-in-redirect terminal (#915) takes the OTHER branch on purpose: it is NOT an
// AdmissionError, so the driver re-raises it and the orchestrator's join catch stamps
// `reason: String(e)` onto the terminal event — the sealed CompletionReason enum has no value for
// "the anonymous join was handed to OAuth", so the discriminator has to ride the reason text.
// Mapping it to a JoinOutcome would drop the message at this seam (that branch emits no reason).
const teamsRedirect = new TeamsJoinRedirectError(
  TEAMS_AUTH_REDIRECT, 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', 'redirected',
);
check('TeamsJoinRedirectError is NOT an AdmissionError (driver re-raises → message survives)',
  !(teamsRedirect instanceof AdmissionError));
check('TeamsJoinRedirectError carries the typed reasonCode in its message',
  teamsRedirect.message.startsWith(`${TEAMS_AUTH_REDIRECT}:`));

const tracerEvents: string[] = [];
const spyTracer: JoinTracer = {
  async start() { tracerEvents.push('start'); },
  async finish(disposition, meta) { tracerEvents.push(`finish:${disposition}:${meta?.outcome ?? ''}`); return null; },
  savedTrace() { return null; },
};
const stubPage = {
  isClosed: () => true,
  close: async () => {},
} as unknown as Parameters<typeof createBrowserJoinDriver>[0];
const stubInv: Invocation = {
  platform: 'google_meet',
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  botName: 'TINA',
  redisUrl: 'redis://localhost:6379',
};
const driver = createBrowserJoinDriver(stubPage, stubInv, Date.now, { tracer: spyTracer });
await driver.withdraw('stopped');
check('withdraw() discards active join trace before closing the page',
  tracerEvents.length === 1 && tracerEvents[0] === 'finish:discard:stopped');

// Regression (Mục 3 review P1 #3): a hung tracing.stop() inside withdraw() must NOT starve
// page.close() past orchestrator's 8s withdraw budget.
let pageClosed = false;
const openStubPage = {
  isClosed: () => pageClosed,
  close: async () => { pageClosed = true; },
} as unknown as Parameters<typeof createBrowserJoinDriver>[0];
const hungTracer: JoinTracer = {
  async start() {},
  finish() { return new Promise<null>(() => { /* intentionally hung */ }); },
  savedTrace() { return null; },
};
const driverHung = createBrowserJoinDriver(openStubPage, stubInv, Date.now, {
  tracer: hungTracer,
  withdrawTraceCapMs: 40,
});
const tWithdraw = Date.now();
await driverHung.withdraw('stopped');
check('withdraw() caps trace discard wait and still closes page quickly when tracing.stop hangs',
  pageClosed === true && Date.now() - tWithdraw < 500);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
