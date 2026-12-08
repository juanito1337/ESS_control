# Tesla Preview Refresh Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development for the implementation and review. Steps use checkbox syntax for tracking.

**Goal:** Correct fresh Tesla SoC refresh so the display-only preview can create a plan while charging automation stays disabled.

**Architecture:** Preserve the existing correlated HA-to-Node-RED request/response protocol. Revalidate a genuine selected Fleet coordinator snapshot before replacing it with another forced read; accept only an original Tesla timestamp strictly after the request and no later than current time.

**Tech Stack:** Existing Python asyncio, HA Fleet/MQTT bridge, offline unittest and Node ES-module planner tests. No dependencies.

**Spec:** `docs/superpowers/specs/2026-11-29-tesla-preview-refresh-fix-design.md`

## Global Constraints

- No physical test, charging, stopping, current, mode, or wake command during development/installation.
- `tesla-auto-tab` and `wallbox-test-tab` stay disabled; enabled/commissioningConfirmed/independentStopConfirmed/testControllerDisabled remain false.
- Do not erase, reset or bypass legacy SESSION_RESTART_UNCERTAIN history.
- Only original source timestamp, strictly after request and <=now; preserve successful six-field correlated response and MQTT topics, total120s/work115s budget, forced-read gap>=10s.
- Preserve vehicle identity, disconnected/error/backoff guards, single-request serialization, cancellation cleanup, unchanged-SoC/new-time acceptance.
- Existing dirty linked worktree is reused. Capture task-owned baselines, no broad commit/push or unrelated edits.

## Review Focus

- Each read returns a slightly future timestamp: retry previous evidence after clock catches up instead of replacing it forever.
- Valid post-request source arrives during wait; avoid unnecessary extra API request, but never accept changed vehicle/backoff/failure.
- Equal, stale or permanently future source times must not be stamped as fresh.
- Actual six-field HA response is consumed by real Node reducer and produces fallback preview independently of legacy daily ledger.
- Installation must preserve configured source entity, existing HA packages/cards and all charging-disable flags; no refresh service invocation by installer.

### Task 1: Refresh correction and regression evidence

**Files:** Modify `home-assistant/custom_components/ess_tesla_soc/refresh.py`, component `manifest.json`/`README.md`, `home-assistant/tests/test_tesla_preview_refresh.py`. Add `home-assistant/tests/test_tesla_preview_refresh_pipeline.py` only if it can reuse the existing service harness and call the actual Node modules, without a second fake planner.

**Interfaces:** Input is existing `PreviewRefresh.async_handle(call)` using the selected Fleet coordinator. Output retains `schema_version,request_id,status,soc,observed_at,cable_connected` successful MQTT response, or existing fixed failure. No Node-RED production change expected.

- [x] Reproduce the current timeout offline with per-read source time now+40ms and constant SoC; record RED.
- [x] Add checks for valid post-request data received during the sleep, permanently future data, identity/backoff changes before cached acceptance, and error/cancellation behavior.
- [x] Make the smallest refresh-loop correction, keeping every source/time/safety guard. Bump patch version and document the bug-specific behavior.
- [x] Run refresh/source focused tests and a real HA-service -> Node reducer -> fallback-plan contract test with invalid legacy ledger.
- [x] Report exact changed files, test evidence and limitations, with a task-only diff against saved baselines; independent review gates this task.

### Task 2: Verification, safe installation and delivery

**Files:** Task evidence and installer/release in this plan's `.superpowers/sdd/` directory and private deployment folder. No unrelated product edits.

- [x] Run `npm run verify` and full `python3 -m unittest discover -s home-assistant/tests -v` once on final source; record skips.
- [x] Independently review the whole task delta and installation. Resolve findings through one combined final correction wave and scoped re-review if needed.
- [x] Compare installed component with saved source/baseline; prepare exact narrow update, backup and rollback on native check failure. Preserve HA configuration/settings and all existing cards.
- [x] Native-check, exact file readback, then authorized HA restart; verify service loaded and control tabs/flags remain off. Never invoke Fleet refresh/wake or charging tests automatically.
- [x] Supply a checksummed update block/package and ask for the user's own preview-button result if runtime confirmation is possible; distinguish verified offline plan creation from live confirmation.

## Self-review

The requested bug maps to Task1; tests, review, preservation and installation map to Task2. Inputs/outputs match the unchanged Node reducer. No new UI, planner, commissioning behavior or timestamp tolerance is introduced.
