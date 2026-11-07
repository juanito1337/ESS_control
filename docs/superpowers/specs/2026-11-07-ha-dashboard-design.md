# Home Assistant Shadow analysis dashboard

## Intent and authorization

The user accepted the proposed native Home Assistant dashboard and explicitly
requested implementation with Superpowers. Retain the previously chosen
Subagent-driven method. Implement locally, without another approval round for
the accepted four-part design. The user wants short instructions and no repeated
Node-RED service selection. HA remains display-only; no testing or change to the
plant or installed HA without the user present.

## Existing contract and approach

The deployed cb88e4d Shadow already publishes schema1 JSON to
`ess_control/cerbo/status` (normally10s), `/plan` (at least60s) and retained
`/availability` (`online`/`offline`). The plan includes all selected cycles and
their timestamps, price, current, power, energy and estimated cost. Existing
discovery attaches the plan as future_cycles attributes but not the full status
as attributes; actual installed entity IDs cannot be inferred from unique IDs.

Chosen approach: native MQTT sensor package with a separate, stable dashboard
namespace, plus a native Sections dashboard using Markdown, entities/tiles and
history graphs. This reads existing messages, needs no Flow import or new
Node-RED discovery and has no custom cards/HACS/frontend dependencies. A custom
chart extension was considered but would add installation/upgrade work; reusing
only existing discovered entity IDs would require manual mapping and would lose
diagnostic status fields. The user accepted the native-card approach. Additional
read-only HA sensor definitions are the builder's choice, not a claimed existing
installation or user-provided registry fact.

## Deliverables and boundaries

- `home-assistant/ess-shadow-package.yaml`: MQTT sensors only, with a targeted
  recorder exclusion for the two attribute-heavy bridge sensors.
- `home-assistant/ess-shadow-dashboard.yaml`: full dashboard raw-editor YAML,
  four clearly named sections in German, responsive native cards.
- `home-assistant/custom_templates/ess_shadow.jinja`: one native shared
  `snapshot()` macro, yielding a JSON display model used via `from_json` by
  Markdown cards. Centralize freshness, translation and plan guards here rather
  than repeating them across cards. Native HA custom templates need no add-on;
  install under config/custom_templates and load with the supervised HA restart
  already needed for the sensor package. Later edits need native template reload.
- `home-assistant/README.md`: short installation, configuration-check, actual-ID
  collision handling, removal, compatibility and honest verification limits.
- `home-assistant/tests/`: Python unittest tests using installed PyYAML/Jinja2
  and a deliberately limited HA template helper model; no real HA runtime claim.
- Test-only requirements file records PyYAML6.0.3 and Jinja2 3.1.6; no new Node
  runtime dependencies and no change to existing npm verification requirements.
- Root README/ESS_SHADOW link the new guide without rewriting historical guides.

No modifications to existing Flow JSON, builders, src modules, MQTT projection,
credentials, site limits or accounting. Preserve hashes of flows.json
90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db,
flows-cerbo-test.json
86285b6c833414a7a4d951db6fc7e8d4b81988b78724543b71ea47549d2c6515,
flows-ess-shadow.json
ad369a4e03a9f4ef291d15736cd9f984007a419a27be82a8ff7f82a106beb2f1.
No LAN/Cerbo/HA/MQTT connections, real session/credential access, deployment,
push or merge. Public official docs and local tests only. No automations,
scripts, controls, service calls, mqtt.publish, commands or frontend network code.

## Sensor contract

Use namespace `ess_shadow_*` for both unique IDs and default_entity_id, with the
same explicit IDs in the dashboard. User-changed/colliding IDs must be explained;
default_entity_id is an initial suggestion, never a guarantee about a registry.
Target current documented Home Assistant2026.11 configuration. Older versions
require a configuration check and manual supported-ID mapping, not guessing.

Eight native MQTT sensors:
- `sensor.ess_shadow_status`: state is observed_at, all status JSON attributes,
  expire_after30, process availability topic.
- `sensor.ess_shadow_plan`: state is status, all plan JSON attributes,
  expire_after180, process availability topic.
- `sensor.ess_shadow_process`: raw retained process availability; no expiration
  since this topic is not a heartbeat. Label as last process signal, not proof of
  live telemetry/broker health.
- `sensor.ess_shadow_ev_power` (kW), `sensor.ess_shadow_session_energy` (kWh),
  `sensor.ess_shadow_battery_soc` (%), `sensor.ess_shadow_min_soc` (%),
  `sensor.ess_shadow_current_price` (EUR/kWh): numeric status fields, expire30,
  process availability. Null/missing/invalid values render None/unknown, never0.
  Use telemetry availability additionally for the four telemetry measurements;
  current price is independent of telemetry. Appropriate units/device classes,
  no total_increasing claim for resetting session energy, no invented lifetime
  energy/savings statistics. Preserve valid zero and negative prices.

Exclude only status/plan bridges from recorder to avoid full changing JSON being
stored every10s/plan update. Numeric sensors retain ordinary recorder behavior;
do not replace or restrict the user's existing recorder settings or MQTT account.
No secrets/broker host in the package: it uses the existing HA MQTT integration.

## Display semantics

1. **Überblick:** passive Shadow label and external/existing controllers; actual
   EV connection/state/mode, charging power, session meter, battery/minSoC and
   current price. Missing values are unknown, not zero or disconnected. A session
   meter is never the mobility-period total. No Tesla SoC claim.
2. **Ladeplanung:** readable German status/reason, next deadline, target,
   confirmed period energy, planned/remaining/missing energy, estimated planned
   cost; all future selected cycles as a date/time, EUR/kWh, A, kW, kWh, EUR table.
   Clearly separate proposed future intervals from actual charging. Gate cycles
   and monetary/energy plan claims on fresh schema1 plan, valid_until in future,
   PLAN_VALID/PLAN_PARTIAL and fresh status; protect against future/malformed
   timestamps, unavailable/unknown state and stale retained attributes. Also
   require status/plan state equals its own payload attribute, matching status
   plan_status/reason and status.observed_at >= plan.created_at. If not yet
   aligned, show 'Warte auf passende Statusmeldung'; this may delay display up
   to one status heartbeat and is not proof of an atomic cross-topic snapshot.
   Reject latest status reporting invalid/nonmatching plan status. A partial
   plan has an explicit shortfall. Empty valid plan explains EV absent/target met;
   blocked/expired plan does not imply no demand. Display every cycle, no silent
   clipping; finished intervals are not presented as future. Format actual
   time offsets via as_local, assuming HA timezone Europe/Berlin; include dates.
3. **Verlauf:** native24h history graphs separately by units for actual EV power,
   battery/minSoC and observed current price. History begins at sensor creation
   and depends on existing recorder; no historical backfill, future price curve,
   planned future battery/PV output or energy-dashboard statistics are promised.
4. **Diagnose:** distinguish last process signal, fresh status, fresh telemetry,
   valid plan and price age. Translate SESSION_RESTART_UNCERTAIN as missing
   confirmed charging history and preserve its raw code. Explain empty/expired
   plans. Show plan/status reasons, IDs, creation/validity and ages where present.
   Old deployed code lacks tariff_reason; label it 'vom Flow noch nicht geliefert',
   never as bad credentials. New code supports fixed tariff reasons without
   requiring its installation. Do not imply every unselected interval is known.

All current Markdown claims are freshness-gated, including retained attributes.
Require status observed_at <= now and age <=30s. Current telemetry additionally
requires telemetry_availability online and nonnegative finite telemetry_age_s
plus elapsed time since observed_at <=30s. Current price separately requires a
nonnegative finite price_age_s plus elapsed time <=600s, valid numeric price and
fresh status; it does not require valid planning or fresh telemetry. Show ages
with elapsed time, not just the frozen reported age. Numeric MQTT expiration
measures receipt time, not exact underlying observation age; history charts are
recorded received values and current overview uses the stricter Markdown gate.
Explicit entity_id dependencies include status/plan bridge so the10s observed_at
heartbeat refreshes validity text between plan publications. UI refresh is not
a precision timer or control guard; no installation/runtime acceptance claim.
Fixed display constants may identify product rules (10kWh/weekday07Berlin/
0.30EUR/6–16A/max11kW) only as rules, never actual valid plan/plant settings.

## Verification

TDD tests exercise shipped YAML/templates and the imported shared macro, not a
parallel dashboard implementation. The limited helper uses a FileSystemLoader
for this shipped directory and implements documented JSON filters as needed:
old/new payloads, known restart gate, no data, stale/expired/future/malformed
timestamps, schema/state mismatch, telemetry offline, null vs zero, negative
price/cost, partial/empty plans, all144cycles, timezones/DST and actual-hour
labels. Parse YAML, check references/unique IDs and strictly display-only card/
package topology. Test-helper limitations are explicit. Full Node verify stays
705 tests unless an unrelated issue is discovered; run separate local Python
suite plus protected hashes. Native UI, registry, recorder and installed MQTT
acceptance remain for a supervised installation, not claimed performed.
