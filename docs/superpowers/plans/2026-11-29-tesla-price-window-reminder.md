# Tesla Price Windows and Plug Reminder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Show genuine published cheap-price windows even while unplugged and remind the user in HA and on their Pixel 8 Pro before a window.

**Architecture:** A pure Shadow projection computes stable price windows using the existing normalized Tibber tariff and confirmed Tesla wish price. An optional HA package validates the same published windows, renders them, and sends reminders using HA-only helpers and notification actions. Charging planners and hardware writers remain unchanged and disabled.

**Tech Stack:** Existing JavaScript ES modules, Node.js built-in tests, Node-RED generated Functions, HA 2026.10.4 YAML/native Jinja, Python unittest. No new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-11-29-tesla-price-window-reminder-design.md`

## Global Constraints

- No charging, stopping, mode, current, or Tesla wake command; no physical tests.
- Live `tesla-auto-tab` and `wallbox-test-tab` remain disabled; all four automatic-controller local flags remain false.
- Existing dirty worktree, private service selections, local Function patches, broker credentials, and HA views must be preserved. No broad regeneration over a live customized graph.
- Use existing confirmed Tesla price cap; no second price limit or inferred energy/SoC requirement.
- Published today/tomorrow only; gaps and expiry must not create imaginary cheap windows.
- Default reminder lead60 minutes; configurable5–180 minutes. Helpers restore user choices after restart. Installation initializes new helpers to60 and enables requested reminders once, without resetting later choices.
- Notify only HA persistent notifications and `notify.mobile_app_pixel_8_pro`; never iPad/all devices. No real test message without announcement.
- The user explicitly approved implementation; retain the previously selected subagent-driven execution method. No extra routine implementation approval round.

## Review Focus

- A continuous cheap window already started: remain visible but never send a late plug reminder.
- Cutoff changes, partial tomorrow prices and negative prices: recompute genuine contiguous windows without dependence on a valid charging plan.
- Fresh status envelope with stale underlying plug measurement: suppress notifications.
- HA restart/10-second MQTT ticks/clock rollback: stable IDs and restored dedupe prevent repeated reminders.
- Customized live publisher and HA defaults: preserve unrelated code/config and user helper values.

---

### Task 1: Independent Node-RED price opportunities

**Files:** Create `src/ess-shadow/tesla-price-opportunities.mjs`, `tests/ess-shadow-tesla-price-opportunities.test.mjs`; modify `src/ess-shadow/mqtt-payload.mjs`, `scripts/build-ess-shadow-flow.mjs`, and relevant focused payload/flow tests.

**Interfaces:** Export `buildTeslaPriceOpportunities({nowMs,tariff,maxPriceAgeSeconds,maxPriceEurPerKwh})` returning `{schema_version:1,state:'READY'|'NO_CHEAP_WINDOW'|'UNAVAILABLE',observed_at,fetched_at,valid_until,coverage_end,price_limit_eur_per_kwh,windows}`. Dates are canonical UTC ISO strings or null. Each window is `{id:'ts-'+originalStartMs,start,end,min_price_eur_per_kwh,max_price_eur_per_kwh}`. Windows are ordered, nonoverlapping, at most200; IDs retain the true merged start even after it passes. Keep ongoing windows until their end, discard wholly elapsed windows. Treat contiguous normalized tariff intervals at or below cap as one window. Cap range[-1,2] EUR/kWh, all values finite; intervals15/60minutes, horizon at most50hours and200rows. Accept fresh `currentOk` tariffs with `OK` or `PRICE_HORIZON_INCOMPLETE`; never require vehicle/session/SoC. Expiry is bounded by fetched time+price age and published coverage, never refreshed by status tick alone.

**Produces:** Add `ev_price_opportunities` to `buildStatusPayload` independently of `plan_status`, telemetry and EV connection. Generated publisher embeds the actual new module. Existing executable/fallback planner behavior is unchanged.

- [x] Write failing tests for unplugged/invalid-plan display, equality/negative threshold, merged and split windows, stable ongoing IDs, partial horizon, cap change, malformed/gapped/stale/future tariff and no action output.
- [x] Run focused Node tests; record the expected initial failure.
- [x] Implement pure projection and wire status/build embedding.
- [x] Run pure/payload/generated-flow focused tests. Leave regenerated exports to root integration to avoid concurrent file changes.

### Task 2: HA display and notification package

**Files:** Create `home-assistant/tesla-price-reminder-package.yaml`, `home-assistant/tesla-price-reminder-cards.yaml`, `home-assistant/custom_templates/tesla_price_reminder.jinja`, `home-assistant/tests/test_tesla_price_reminder.py`; add focused independent dashboard tests as needed. Do not change existing main dashboard/package or common template harness without coordination.

**Consumes:** Task1 `ev_price_opportunities` nested inside existing `ess_control/cerbo/status` plus envelope `observed_at`, `telemetry_availability`, `telemetry_age_s`, `ev_connected`. Existing raw status availability may be offline for an invalid legacy plan; this must not hide valid opportunities.

**Produces:** One MQTT sensor `sensor.ess_tesla_price_opportunities` with validated bounded attrs; native card stack with windows plus `input_boolean.ess_tesla_price_reminder_enabled` and `input_number.ess_tesla_price_reminder_lead_minutes` (restore, no resetting initial values). Use private restoring `input_text` helper(s) for a bounded history of notified stable window IDs. Send at most one normal reminder attempt per window/channel; use fixed HA notification ID and phone tag so duplicates replace. Do not claim confirmed phone delivery.

**Rules:** Evaluate periodically (each minute), on fresh sensor/settings changes and HA startup. Require enabled, fresh<=30s envelope, source price expiry still future, confirmed `ev_connected:false`, `telemetry_availability:online`, effective telemetry age including envelope elapsed time<=30s, and future window start within configured lead. No dependence on SoC, no claiming charging need. No scheduled delay retaining invalidated prices; choose a due current genuine window. Persist dedupe across normal restart. Unknown state must not be read as unplugged. Notification text includes start/end, price range and optional charging language; phone links to ESS prices/dashboard. Services limited to helpers, persistent notifications and Pixel8Pro notify.

- [x] Write failing actual-Jinja/YAML tests for always-visible unplugged windows, min/max prices, ongoing window not due, stale source/envelope/plug, connected/unknown, lead boundaries, duplicate/restored cache, price cancellation and phone destination.
- [x] Run tests and record initial failure.
- [x] Implement shared sanitizing/model macros, package and native cards. Keep HTML/Markdown escaped and no arbitrary service from received MQTT payload.
- [x] Run focused tests; use the real shipped YAML/Jinja, not implementation-mirroring stand-ins. Document first-install helper initialization in file comments.

### Task 3: Integration, regression review, safe installation and release

**Files:** Add `TESLA_PRICE_REMINDER.md`, task evidence under `.superpowers/sdd/2026-11-29-tesla-price-reminder/`, installation helper and release under private/local task artifacts. Modify repository README/build artifact only for this feature.

- [x] Independently review both tasks against approved spec and interfaces; resolve findings with implementers.
- [x] Rebuild exports and run `npm run verify` plus `python3 -m unittest discover -s home-assistant/tests -v`; inspect exit codes/counts and record existing skips honestly.
- [x] Compare generated new publisher with private live publisher; merge only the new pure module/projection while preserving live DESS/private diagnostic/VRM patches and local settings. Prepare exact diff and confirm only read-only tab nodes affected.
- [x] Prepare backup/idempotent HA install for two new package/template files + existing packages include, preserving existing settings and unrelated files. Native HA check must pass; rollback on failure. Use browser UI for new card/view addition and preserve existing views.
- [x] Fetch fresh Cerbo flows/revision and states, verify both charging tabs disabled, deploy only read-only telemetry change with fresh revision guard and verify exact readback.
- [x] Install HA files, native-check, restart if needed, verify entities/macros and existing views. Initialize only newly installed reminder helpers to60/on through their explicit HA helper services; never send ENABLE/START/STOP to charging.
- [x] Verify real received price windows/expiry in HA and disabled charging tabs. Test notification decisions locally without actual phone send; announce any desired real notification check first.
- [x] Produce a reproducible Node-RED/HA update package with short install/rollback instructions and truthful validation/install status. Do not commit/push unrelated dirty work.

## Self-review

The approved display, source, controls, duplicate handling, phone and disabled-charging requirements each map to Task1, Task2 or Task3. Core and HA use the exact property schema above. Hardware/executable planning remains out of scope. Task1 and2 have disjoint ownership and can proceed concurrently; integration/deployment is sequential.
