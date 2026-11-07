# Home Assistant Shadow Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A native, German, display-only HA dashboard for the existing Shadow MQTT data, without another Node-RED import.

**Architecture:** A native MQTT package introduces eight dedicated display sensors with predictable suggested entity IDs and numeric units. A native Sections dashboard reads their current states/attributes, explains gates and shows future cycles separately from actual history. Separate offline Python tests execute the shipped Jinja templates with limited HA helper equivalents.

**Tech Stack:** Home Assistant2026.11 native MQTT/Sections/Markdown/history graph; YAML; test-only Python3, PyYAML6.0.3, Jinja2 3.1.6; existing Node22 verification unchanged.

**Spec:** docs/superpowers/specs/2026-11-07-ha-dashboard-design.md

## Global Constraints

- Existing deployed cb88e4d and current schema1 topics only: ess_control/cerbo/status, ess_control/cerbo/plan, ess_control/cerbo/availability.
- Local files/public official docs only. No LAN/Cerbo/HA/broker/credential/session-file access, deployment, push or merge. HA display-only; no commands, automations, scripts, toggles or service calls.
- No Flow JSON/builder/src/accounting changes. Preserve original90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db, bounded86285b6c833414a7a4d951db6fc7e8d4b81988b78724543b71ea47549d2c6515, Shadowad369a4e03a9f4ef291d15736cd9f984007a419a27be82a8ff7f82a106beb2f1.
- Eight IDs: sensor.ess_shadow_status, sensor.ess_shadow_plan, sensor.ess_shadow_process, sensor.ess_shadow_ev_power, sensor.ess_shadow_session_energy, sensor.ess_shadow_battery_soc, sensor.ess_shadow_min_soc, sensor.ess_shadow_current_price. Same unique_id suffix and default_entity_id; collisions/user renames require real-registry mapping, never assumed absent.
- Status/numeric expiration30s, plan180s; process retained event is not a heartbeat. Additional telemetry availability for EV power/session energy/battery/minSoC, not price.
- Unknown/null/missing invalid numeric data must never become0; valid zero and negative prices/costs survive. Session meter is not period energy.
- Full changing status/plan bridge attrs excluded from recorder only by their exact two entity IDs. Do not override existing global HA MQTT/recorder configuration or add credentials.
- Native cards only/no HACS. Future cycle claims require fresh schema1 status/plan, state/own attribute equality, matching status plan_status/reason, status.observed_at >= plan.created_at and valid_until future. Pending alignment means waiting for matching status, not an atomic snapshot guarantee. Render every cycle without truncation; past intervals not labelled future. Old missing tariff_reason means not delivered, not auth failure.
- Markdown current telemetry requires reported telemetry_age_s plus elapsed status time <=30s; price separately price_age_s plus elapsed <=600s. Both require fresh nonfuture status/schema1. Numeric MQTT expiration is receipt age, not an exact source-age timer; overview uses strict Markdown guards and history shows received observations.
- History begins when recording starts; no backfill or future full price/PV/battery curve. Installed configuration/registry/HAUI/MQTT/recorder acceptance remains unperformed and documented.

## Review Focus

1. Expired attributes/queued mismatching messages must not leave a convincing usable future plan: Task2 renders expired/future/invalid/disagreeing states/reasons/status-before-plan timestamps and requires blocked/waiting output/no rows; test telemetry_age_s plus elapsed becoming too old while receipt is young.
2. Old status omits tariff_reason while plan is restart-blocked: Task2 uses old/new fixtures and translates restart gate without claiming bad authentication or inventing history.
3. A missing numeric value or fresh telemetry outage must not draw a zero or disconnected state: Task1 tests null/zero/negative, explicit availability paths and Task2 tests unknown connection.
4. Reused HA registry names/recorder exclusions could target the wrong sensor: Task1 checks names/unique IDs and exact targeted excludes; Task2 explains collisions/renames/config merge and checks all references resolve to package IDs.
5. Future plans cross local midnight/DST and may contain144cycles: Task2 renders date/time offsets and every row, partial shortfall, valid empty reasons and negative estimated cost; no invented execution/savings.

---

### Task 1: Native read-only MQTT package and test harness

**Files:**
- Create: home-assistant/ess-shadow-package.yaml
- Create: home-assistant/requirements-test.txt
- Create: home-assistant/.gitignore (Python bytecode only)
- Create: home-assistant/tests/ha_template_env.py
- Create: home-assistant/tests/test_mqtt_package.py

**Interfaces:**
- Consumes: existing mqtt-payload schema1 as documented in the spec, unchanged topics.
- Produces: eight stable suggested IDs in Global Constraints, raw status/plan attributes, five numeric history sensors and raw last process signal.
- Produces test helper `render_template(template, *, states=None, attributes=None, now=None, value_json=None, value=None, config=None) -> str`, where states is entityID→state string, attributes is entityID→dict and now an aware datetime; helper supplies only HA template APIs actually used and documents that this is not HA itself. Use Europe/Berlin as test local zone.

- [ ] **Step 1: Write failing unittest cases against missing shipped package.** Assert8unique sensors/expected IDs/topics/expiry/process-not-heartbeat; no commands/host/credentials; attrs on exactly2bridges; exact2entity recorder exclusion; numeric None vs0 and validnegative price; no total_increasing session claim; telemetry outages via scoped availability and price independent. Meaningful behavioral renders of shipped value/availability templates, not duplicated conversion code.
- [ ] **Step 2: Run `python3 -m unittest discover -s home-assistant/tests -p test_mqtt_package.py -v`; retain expected assertion/missing-deliverable RED.** PyYAML/Jinja2 already available; no dependency installation needed locally.
- [ ] **Step 3: Implement native MQTT package and limited helper.** Set explicit unique_id/default_entity_id, units and valid supported classes. Bridge state extraction and numeric templates tolerate missing/invalid/null/schema changes without retaining plausible old success due template exceptions. Do not attach changing JSON attrs to numeric sensors. All8 subscribe only, no write topics/actions. Recorder excludes only two bridges. Include concise install-purpose comments, no real broker details.
- [ ] **Step 4: Run focused unittest GREEN, then existing full Node `npm run verify` once with Node22 PATH.** Check generated artifacts remain unchanged and `git diff --check`; self-review actual YAML/helper/tests. Report any unsupported HA assumption rather than claiming installed validation.
- [ ] **Step 5: Commit only Task1 files.** Write complete RED/GREEN/commands/output/self-review/limits report to this plan's ignored task-1-report.md; return short status/SHA/test summary.

### Task 2: Four-section native dashboard, behavioral coverage and install guide

**Files:**
- Create: home-assistant/ess-shadow-dashboard.yaml
- Create: home-assistant/custom_templates/ess_shadow.jinja
- Create: home-assistant/tests/test_dashboard.py
- Create: home-assistant/README.md
- Modify: README.md (one dashboard guide link)
- Modify: ESS_SHADOW.md (one current dashboard guide link)
- Modify if required by actual dashboard templates: home-assistant/tests/ha_template_env.py (only small missing documented HA helper equivalents; retain Task1 tests).

**Interfaces:**
- Consumes: Task1 exact eight sensor IDs/templates/helper signature. All plant observations are historical, not live fixture truth.
- Produces: full raw-editor dashboard YAML, four German sections (Überblick, Ladeplanung, Verlauf, Diagnose), native cards only. No sensor names tied to old actual discovery IDs.

- [ ] **Step 1: Write failing tests rendering shipped dashboard Markdown.** Cover no data, known old restart-blocked/CHARGED fixture, old missing tariff_reason, new explicit tariff reason, telemetry outage, valid/partial/empty/infeasible plan, expired/future/malformed timestamps, schema/state/reason disagreement and status earlier than plan, stale retained attrs, effective source age beyond30s despite status younger than30s, negative and zero price/cost,144cycles and Berlin date/DST. Assert no plan rows or false zero when blocked; rawcode retained with understandable German explanation. Validate all entity refs/card types and no actions beyond none/more-info, no controls/automations.
- [ ] **Step 2: Run `python3 -m unittest discover -s home-assistant/tests -p test_dashboard.py -v`; record RED for the missing dashboard/behavior, not helper setup errors.**
- [ ] **Step 3: Implement dashboard native Sections layout and one native shared snapshot() macro in custom_templates/ess_shadow.jinja.** Macro emits a JSON display model; Markdown cards import it and use from_json, centralizing guards/translation instead of duplicating logic. Extend limited helper FileSystemLoader and documented JSON filters, without changing signature. Overview shows actual values and external-control/passive label. Planning has translated status/reason, freshness-gated quantities/estimatedcost and all future cycle rows with dates/time/price/A/kW/kWh/EUR. Invalid/partial/empty states must be explicit. Use dependencies on status+plan so status heartbeat re-evaluates validity. Diagnostics explain connection/telemetry/plan/price separately; missing old tariff_reason is not an auth failure. History has separate24h actual-power, SoC and observed-price charts with units. Do not draw a full future price curve or claim forecast/execution/savings.
- [ ] **Step 4: Write short German guide and entry links.** Package install merges under existing homeassistant/packages, never duplicate/replace existing keys; exact file paths including config/custom_templates/ess_shadow.jinja, config check before supervised HA reload/restart; uses existing MQTT integration/password untouched. Shared macro is native (no HACS); initial supervised restart loads it, later native reload applies edits. New empty dashboard raw editor, not replacement of existing dashboards. Check eight actual IDs and handle collisions/custom IDs in macro/dashboard and targeted recorder excludes; package bridges not recorded, numeric history retains existing recorder constraints. Full explicit HA2026.11 documented target; older versions require check/support-ID handling. No Node-RED import/service/token change. Explain unknown history, old/new tariff support, plan expiration and passive status; no controls; removal affects only added files/dashboard. Link official primary docs.
- [ ] **Step 5: Run full Python suite, Node `npm run verify` once after final source changes, protected hashes, YAML parse/card refs and `git diff --check`.** Self-review shipped configuration and install path. No tests of prose or live HAruntime. Record exact counts and limits, never label template-model tests installed HA acceptance.
- [ ] **Step 6: Commit only Task2 files.** Report full tests/commands/RED/GREEN/self-review/concerns in ignored task-2-report.md; return short status/SHA/test summary. Root owns final whole-branch review, root verification and local-only handoff.
