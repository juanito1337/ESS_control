# Cerbo test readiness: conservative safety repairs

Date: 2026-11-03. Basis: `a5ad1b9` and the local safety review of 2026-11-01.
Authorization: the user selected the conservative session state machine and now
requests implementation, further checks and preparation for a supervised test
on 2026-11-04. The earlier subagent-driven execution preference is retained.

## Intent and boundaries

Repair the demonstrated defects in the existing bounded ESS test and passive
ESS/EV shadow observer. Produce deterministic, locally tested import artifacts
and an operator handoff. All work is local. No Cerbo, installed Node-RED,
plant MQTT, LAN device, deployment or actuation access is allowed.

The shadow graph has zero `victron-output-*`, zero `mqtt in`, zero command
topics. The bounded test has exactly one writer, to
`/Settings/CGwacs/BatteryLife/MinimumSocLimit`, without an initial value.
No EV executor, ESS mode writer, export request, dynamic load controller or
unattended charging capability is introduced. `flows.json` stays byte-identical.

## Chosen approach

The user chose an explicit conservative session state machine over a settling
timer or an unverified producer session ID. Keep the durable balance separate
from provisional transition evidence. Repeated old values and receipt times do
not establish session identity. Unknown attribution produces an unusable plan,
not a guessed energy balance. The 2026-11-01 replug design remains the basis;
this document adds fixes established by the subsequent review.

## Bounded ESS test

- A baseline value received after target authorization does not prove the
  target command was applied or cancelled. While its application remains
  unconfirmed, retain the pending journal and block new tests. A later target
  observation must still enter recovery.
- After an issued target, normal completion requires target observation and
  a subsequent restoration/readback sequence. A session aborted before any
  target can be emitted may complete from its unchanged baseline. On boot,
  pending write outcome is unknown; baseline alone must not erase that duty.
- Any corrupt sibling journal slot blocks new tests; a surviving older
  completed record must not hide a possible newer pending record. Preserve
  evidence and report manual recovery rather than silently rebasing.
- Retain existing authorization, price/freshness checks, bounded target,
  persisted four-attempt restore budget and final one-use write guard.
- The 15-minute deadline remains a software recovery deadline, not an
  independently enforced device expiry. Neither ordinary file readback nor
  the test proves `fsync`/hard-power-loss durability. Document these limits.

## Shadow session observation and accounting

- Introduce a focused pure observer module, with ordered/latching connection
  edges outside the replaceable durable ledger and pending I/O object.
- Preserve disconnect/reconnect evidence even when both arrive during an
  unrelated write. Consume each energy/time revision at most once as evidence;
  timer ticks and readbacks do not create a fresh pair.
- Confirm reconnect only with a new fixed time anchor after the recorded
  disconnect plus an independent meter-reset witness (lower than the prior
  baseline, or an explicitly observed zero). Require two independently
  refreshed compatible energy/time pairs. Their anchor tolerance is one second;
  energy is nondecreasing. Conflicting pairs restart confirmation, without
  modifying the accepted sum. Status must be fresh but need not change value.
- A new nonzero first meter below the old baseline is countable from zero once
  confirmed. Equal/higher first meters without reset evidence remain
  `SESSION_BOUNDARY_PENDING`, including after restart. An observed zero can
  establish the reset even when the old baseline was zero.
- A possible continuous-session regression makes the plan unusable immediately;
  latch a genuine regression only after independent confirmation with the
  unchanged session anchor and no disconnect evidence.
- Distinguish an accounting-neutral observation from confirmation of a new
  identity. With continuous observed connection, no unresolved boundary or
  restart ambiguity, an unchanged accepted meter and nondecreasing raw timer
  may keep the existing balance usable while charging is paused. Drifting
  receipt-time minus duration alone does not invalidate this neutral case.
  Never move an accepted anchor to follow pauses or use neutrality to clear an
  unresolved reconnect. A new zero-energy baseline may have explicitly unknown
  identity; in schema 2 permit `lastSessionStartMs: null` while connected only
  when `lastSessionEnergyKwh === 0`. Do not fabricate a wall-clock anchor. The
  first positive credit requires independent attribution/confirmation; if it
  cannot be established after a pause or restart, remain pending.
- Preserve and count a delayed positive final meter from the old session while
  disconnected when attribution is confirmed; ambiguous tails remain pending.
- At window rollover, count a proven wholly new-window session from zero.
  An unchanged continuous meter can establish a new baseline with zero delivery.
  A positive difference spanning an unobserved boundary cannot be allocated:
  return `SESSION_WINDOW_AMBIGUOUS` and no usable plan. Never silently discard
  new-window energy or assume an unknown split.
- Reject physically impossible positive counter jumps before durable credit.
  Use a deliberately generous physical EVCS bound of 26 kW, 30 seconds of
  sample skew and 0.01 kWh quantization allowance; this does not replace the
  11 kW planning ceiling. Test fixtures must use physically possible time spans.
- Corrupt sibling session slots must not silently select a possibly stale
  balance. Fail closed and preserve files. Retain schema 2 where its existing
  fields are sufficient; add no unsafe automatic migration or reset tool.
- Restart evidence limit: schema2 cannot preserve an observed but unconfirmed
  old-session tail across a process crash. Boot from an already-disconnected
  durable record, or a connected null/zero identity, in the same mobility
  window therefore remains `SESSION_RESTART_UNCERTAIN`; fresh neutral samples
  and a new session's two pairs do not clear this history gap. Reconnects whose
  disconnect was observed in the live runtime and continuation of committed
  known-anchor connected records remain supported. Old-period uncertainty may
  clear only at an independently safe new-window boundary, never by silently
  resetting same-window history. Operator reconciliation is required for the
  unresolved same-window case; there is no automatic ledger-reset tool.

## Publication and monitoring

- Status publishes at most once per 10 seconds in normal operation, with one
  immediate transition to invalid allowed. Avoid invalid/valid plan churn just
  because unchanged samples refreshed in separate messages. Renew valid plans
  before the previously published deadline and at most every 60 seconds.
- A broker connection event republishes all eleven retained discovery records
  and process availability; constructing a BOOT message is not an acknowledgment.
- Unknown EV connection remains unknown/unavailable in HA, never falsely OFF.
  Preserve separate process availability and per-telemetry health.
- Bound normal continuous-energy file writes to one per 10 seconds, retaining
  the most recent uncommitted candidate. Connection/window boundaries persist
  promptly. Unpersisted delivery never supports a usable plan.
- Keep fixed Tibber HTTPS, request provenance, sanitized envelopes, exact MQTT
  topic allowlist, non-retained runtime messages and local-only credentials.

## Validation and handoff

TDD for each demonstrated bug, generated-Function VM tests, all message orders,
I/O overlap/replay, restart, price and telemetry failure, clock rollback,
corrupt storage, window boundaries, source bursts and broker reconnect.
Run the complete build/test verification and a fresh independent final review.
Do not promise physical safety, cost savings, source timer semantics, correct
service selection, effective broker ACLs or hard shutdown without a supervised
installation test. Report any remaining release blockers explicitly.

Update both runbooks and README with the exact import file, current hashes,
private-backup/credential preservation, staged passive-first test steps,
manual stop/restore and the continuing ban on unattended operation. Existing
configured flow/journal files on the Cerbo must not be overwritten or deleted.
