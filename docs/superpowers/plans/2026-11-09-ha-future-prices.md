# Published Tibber prices implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the published upcoming Tibber price intervals in the ESS Shadow HA dashboard.

**Architecture:** Add a compact optional field to status and render two native cards in a second view.

**Tech Stack:** Node 22, generated Node-RED flow, HA native Markdown and Jinja, Python test harness.

**Spec:** docs/superpowers/specs/2026-11-09-ha-future-prices-design.md

## Global Constraints

Local-only implementation and fixtures. No plant, HA, Tibber account or MQTT
connection. Keep topics, credentials, sensors, charging/journal logic,
`flows.json` and `flows-cerbo-test.json` intact. Preserve previous consumer
compatibility and keep HA native. No push, deployment or merge. Git commits use
per-command identity `git -c user.name=Codex -c user.email=codex@local`.

### Task 1: Project and display upcoming prices

**Files:** `src/ess-shadow/mqtt-payload.mjs`, `scripts/build-ess-shadow-flow.mjs`,
generated `flows-ess-shadow.json`, `tests/ess-shadow-mqtt-payload.test.mjs`,
`tests/ess-shadow-flow-structure.test.mjs`, `home-assistant/ess-shadow-dashboard.yaml`,
`home-assistant/custom_templates/ess_shadow.jinja`, focused tests under
`home-assistant/tests/` and its HA shim as needed. Controller owns docs and
runbook hash follow-up.

**Exact contract:** `buildStatusPayload` adds `price_horizon` with value
`null` or `{start, interval_minutes, prices, valid_until}`. `start` is the
current interval's end in UTC ISO 8601, including when `prices` is empty.
Subsequent starts follow by cadence. `interval_minutes` is 15 or 60. `prices`
is a dense array of finite signed EUR/kWh numbers with at most 196 or 49
respectively. `valid_until` is UTC ISO 8601, capped at the current coverage
end and the original fetch time plus the configured max price age. Use the
runtime-revalidated display tariff with its real configured max price age.
Require `currentOk`, `OK` or `PRICE_HORIZON_INCOMPLETE`, current interval
present and covering now, valid expiry and contiguous, well-formed future
intervals. Reject malformed or oversized projection as null and preserve
current status fields. No further slots is a valid empty array. An older
producer can omit the field. Never derive an interval from an unvalidated
gap or mix past values into the array.

**Display:** Second native Sections view with title `Strompreise`, path
`ess-shadow-preise` and separate `Heute` and `Morgen` Markdown cards bound only
to the existing status entity. Use one reusable renderer in the existing
custom template. Require schema 1, matching status heartbeat and timestamp
within 30 seconds, a well-formed schedule with offset-aware timestamps,
valid expiry (max 600 seconds from heartbeat), correct finite array shape,
and fresh effective price age using the status field. Read state and clock
at render time. Require start after the producer heartbeat and at most one
cadence after it. Recompute times using absolute seconds, use local dates for
selection in Europe/Berlin (HA timezone already required) and exclude slots
that have since started. Render local start/end with UTC offset and total
EUR/kWh. Tell apart no future intervals today, no published intervals for
tomorrow, and unavailable or stale data. Present only published intervals.
Reuse existing display guards where it keeps code simple.

- [x] Add focused failing tests using the actual producer/flow builder and HA
  templates for today-only, signed/zero and above-cap values, hourly and 15
  minute cadence, fall-back, an invalid plan with usable prices, absent
  horizon, freshness/expiry and malformed or oversized data. Existing
  dashboard and status contract tests keep covering their original areas.
- [x] Implement to contract and regenerate Shadow via `npm run build:ess-shadow`.
- [x] Run focused Node tests for affected files and local Python suite.
  Node 22 path if needed is
  `/tmp/ess-node22-hkrjnyww/node-v22.14.0-linux-x64/bin`. Report test evidence
  and a task commit to the controller. Do not perform whole-branch verification.
