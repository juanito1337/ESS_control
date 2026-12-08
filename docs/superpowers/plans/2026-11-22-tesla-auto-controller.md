# Tesla Automatic Charging Controller Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development. Steps use checkbox syntax. Development only: no deployment or physical tests.

**Goal:** Build a default-disabled production Tesla wallbox controller driven by SoC, target, deadline, measured energy, prices and actual grid headroom.
**Architecture:** A pure planner/controller is isolated from a correlated journal/runtime and generated Node-RED adapters. A separate HA package exposes confirmed enable, stop and operating evidence; Dynamic ESS remains owner of house battery.
**Tech Stack:** Existing Node22 ESM, Node-RED Victron core nodes, Python HA YAML/Jinja tests, no new dependencies.
**Spec:** `docs/superpowers/specs/2026-11-22-tesla-auto-controller-design.md`, refining approved `docs/superpowers/plans/2026-11-22-tesla-live-roadmap.md`.

## Global Constraints

- No deployment, LAN/vehicle calls or unattended physical tests.
- Default disabled, local commissioning and independent stop confirmations required; grid default12000W, hard maximum14000W, max16A/11000W, three phases.
- Dynamic ESS unmodified; only EVCS SetCurrent/StartStop writes; only one owner.
- Preserve all dirty prior work, installed bindings and credentials. No commits containing unrelated work.
- Existing preview, short test and legacy journal independent.

## Review Focus

1. Buffered/replayed ENABLE, duplicate tabs and stale hardware messages cannot energize.
2. A stale/faulted source cannot keep running while fresh unrelated samples arrive.
3. Meter reset, tariff gap, new settings or changing Fleet SoC cannot duplicate requested energy.
4. Manual stop/current/mode change cannot be overwritten by restoration or later plan ticks.
5. IO timeout/late callbacks/redeploy preserve unknown write state and prevent later unsafe start.

### Task 1: Pure planner and continuous controller

**Files:** Create `src/tesla-auto/planner.mjs`, `src/tesla-auto/controller.mjs`, `tests/tesla-auto-controller.test.mjs`, `tests/tesla-auto-planner.test.mjs`.
**Interfaces:** Exact signatures and schema in spec Interfaces. Runtime consumes actions unchanged. No IO. Snapshot interface as spec.
- [x] Write failing tests covering disabled boot, complete cheap/above-wish schedule, true vs estimated SoC, energy target, >120s continuous charge, changing headroom, target/price updates, manual stop latching, stale/future inputs, meter reset, journal/readback/timeout/recovery paths.
- [x] Run new tests and confirm failure before production implementation.
- [x] Implement planner and `createTeslaAutoState`/`transitionTeslaAuto`; export AUTO_SAMPLES. Resolve omitted internals conservatively, document decisions.
- [x] Run targeted tests, self-review, report exact commands and remaining limits.

### Task 2: Source contract, journal runtime and generated flow

**Files:** Create `src/tesla-auto/sources.mjs`, `src/tesla-auto/runtime.mjs`, `scripts/build-tesla-auto-flow.mjs`, `tests/tesla-auto-runtime.test.mjs`, `tests/tesla-auto-flow.test.mjs`; modify shadow builder only to publish sanitized snapshot/invalidate faults; modify package build for new export. Generate `flows-tesla-auto.json` and shadow artifact.
**Interfaces:** Runtime consumes Task1 transition actions; source and runtime signatures, fixed topics, snapshot fields and local config exactly spec. HA command/status contract shared with Task3. Coordinate status attribute names directly with Task3.
- [x] Write and run failing parser/runtime/VM tests: default disabled, strict command freshness/retain/dedupe, journal corruption/exactness/IO timeout and stale generations, owner conflict, one-use final write fence, no initialization writes, scoped errors, real generated flow and byte-for-byte artifacts.
- [x] Implement sources/runtime/builder using existing journal codec and template patterns, no edits to old controller. Snapshot must invalidate immediately on any scoped telemetry fault. Include nonretained periodic sanitized state and immutable fixed output paths.
- [x] Test generated functions in VM with fake time and in-memory files; no network.
- [x] Rebuild exports and targeted tests; report integration decisions and evidence.

### Task 3: Home Assistant operation and release guide

**Files:** Create `home-assistant/tesla-auto-package.yaml`, `home-assistant/tesla-auto-cards.yaml`, `home-assistant/tests/test_tesla_auto.py`, `TESLA_AUTO.md`; optional separate template file if needed. Existing dashboard/preview unchanged.
**Interfaces:** Command/status contract per spec and coordination with Task2. Exact HA entity names per spec. MQTT5 handled by Node adapter. No write/deploy on actual HA.
- [x] Write failing YAML/template tests for exact nonretained command schema, confirmed switch, unavailable stale status, only operation buttons, sanitized unknown errors, source measurement time vs estimate.
- [x] Implement native optional package/cards; clear distinction preview vs automatik. Include commissioning blocked reasons, next planned interval, costs, metering and manual stop behavior.
- [x] Document local install/rollback, permissions/topics, old short test disabled, no live activation until joint commissioning, existing power policy and independent stop limitation.
- [x] Run HA focused tests; report exact evidence.

### Task 4: Integration, independent review and local release

**Files:** tests/new integration cases as needed; release under `.superpowers/releases/ESS-Tesla-Automatik-2026-11-22`; operator zip outside repo.
- [x] Independent task reviews, fix meaningful findings, then final whole-change review.
- [x] Run npm verify and full HA unit suite. Confirm existing artifacts still deterministic and no unrelated files reverted.
- [x] Package separate disabled auto flow + matched shadow builder/export + optional HA config/cards + sources/docs + checksums; verify extracted build reproduces artifact.
- [x] Mark readiness accurately: developed and locally tested, NOT installed or physically commissioned. Leave explicit next joint test instructions.
