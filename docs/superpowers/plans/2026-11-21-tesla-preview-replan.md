# Tesla Preview Replan Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Follow test-first cycles for each task.

**Goal:** Add a Home Assistant button that requests a fresh Tesla Fleet measurement and explicitly restarts a display-only planning window.

**Architecture:** A fixed MQTT request/response protocol connects a bounded Fleet refresh service with a pure Node-RED preview reducer. Physical plug observations and charging control remain independent.

**Tech Stack:** Existing ES modules, generated Node-RED flow, Home Assistant Python custom component, native YAML dashboard and Jinja.

**Spec:** `docs/superpowers/specs/2026-11-21-tesla-preview-replan-design.md`.

## Global Constraints

- Preserve existing uncommitted graph features and site settings.
- No charging commands, artificial Tesla timestamps or modifications to physical plug history.
- Exactly one selected vehicle; fixed topics, non-retained QoS 1, bounded 120/130-second waits.
- Offline tests only; clearly distinguish packaged code from installed/live verification.

## Review Focus

- A connected car after a restart must support an explicit new preview without a fictitious plug edge.
- Unchanged numeric SoC with a newer Tesla timestamp must be accepted.
- A stale timestamp after an apparently successful refresh must never create a plan.
- Disconnects, duplicate delivery and late replies must not revive a window.
- Missing wake rights and unavailable Fleet/MQTT must yield useful display states.

## Task 1 — Pure preview lifecycle and planner inputs

**Files:** new `src/ess-shadow/tesla-preview-replan.mjs`, matching tests;
`src/ess-shadow/tesla-fallback.mjs`, existing fallback tests.

- [x] Write and run failing lifecycle and explicit-window tests.
- [x] Implement request parsing, correlation, timeout and plug-observation invalidation.
- [x] Extend fallback calculation to use a manual window while retaining physical plug fields.
- [x] Verify focused tests and report the exact exported interfaces.

## Task 2 — One-shot Fleet refresh service

**Files:** `home-assistant/custom_components/ess_tesla_soc/{__init__,source}.py`,
new refresh helper/service metadata, relevant Python tests and component README.

- [x] Write failing service tests for a fresh unchanged SoC, wake, missing permissions and timeout.
- [x] Implement exact vehicle/wake matching, bounded refresh and original-time serialization.
- [x] Publish request before refresh, correlated result/error afterwards; prevent parallel refreshes.
- [x] Retain the passive bridge unchanged and verify its existing tests.

## Task 3 — Generated flow, HA button and visible status

**Files:** `scripts/build-ess-shadow-flow.mjs`, `src/ess-shadow/mqtt-payload.mjs`,
`home-assistant/ess-shadow-package.yaml`, dashboard, Jinja and integration tests.

- [x] Add failing generated-flow and template/package tests.
- [x] Wire only two fixed MQTT input topics into the pure lifecycle adapter.
- [x] Project pending/error/window states; add native button/script and German status copy.
- [x] Test price changes, fresh source data, disconnect and stale messages through the generated flow.

## Task 4 — Review and release

- [x] Independent review of lifecycle, freshness, public Fleet calls and safety of the preview-only path.
- [x] Run complete Node and Home Assistant suites plus flow generation and diff checks.
- [x] Build an update package with hashes, a backup-preserving HA installer and clear installation instructions.
- [x] Verify extracted package and report installed versus offline-tested status accurately.
