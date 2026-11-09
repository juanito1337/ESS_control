# Reviewable passive Shadow release plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix verified passive-flow problems and ship a matched Home Assistant and Node-RED bundle that lets an operator compare proposed actions and tariff slots.

**Architecture:** Add only a plan identifier and a fixed auth diagnostic to the existing MQTT status schema. Display a joined timeline using the existing JSON bridge. Preserve fail-closed session and hardware behavior.

**Tech Stack:** Node 22, generated Node-RED flow, native Home Assistant Sections/Jinja, Python Jinja fixtures.

**Spec:** docs/superpowers/specs/2026-11-09-shadow-review-release-design.md

## Global Constraints

Use local fixtures, no live system access, real credentials, deploy, push or
merge. Keep `flows.json`, `flows-cerbo-test.json`, hardware I/O, MQTT topics,
sensors, site rules, and guarded recovery behavior. Rebuild the Shadow artifact
from its builder. Do not weaken the restart/history gate or invent fallback
energy. Git commit identity is per command `Codex <codex@local>`.

### Task 1: Repair passive flow evidence and status

**Files:** `src/ess-shadow/{session-observer,tariff,mqtt-payload}.mjs`,
`scripts/build-ess-shadow-flow.mjs`, generated Shadow artifact, existing
focused Node tests. Controller owns documentation.

- [x] Reproduce the null replug witness through generated router and planner.
  The prior connected record has 4 kWh; persist live disconnection still at 4.
  After enough elapsed time to allow 4 kWh physically, queue status connected,
  invalid meter (sanitized null) and timer. Two independent consistent pairs
  showing the same 4 kWh and new timer anchor must remain pending at 4 without
  a write. A genuine lower or zero fresh meter can still establish reset with
  the existing proof. Guard the reset comparison with existing fresh numeric
  evidence. Preserve the last valid numeric meter and timer movement baselines
  across invalid readings, while using latest samples/revisions for freshness
  and proof pairs. Reproduce 4.1 unpaired above durable 4, then null then 0
  before the delayed disconnect, then new 0.125. The pending tail may not be
  forgotten or silently credited. Also reproduce valid timer 1802 then null
  then numeric 1801 during connected continuity. It must latch rollback.
  Keep conservative behavior for ambiguous data.
- [x] Normalize a recognized exact case-insensitive trimmed `invalid token`
  GraphQL error or `extensions.code === 'UNAUTHENTICATED'` to
  `PRICE_GRAPHQL_UNAUTHORIZED`, with no raw text/metadata in runtime payloads.
  Other GraphQL errors remain `PRICE_GRAPHQL_ERROR`. HTTP 401/403 behavior stays.
  Test HTTP 200 through the generated reducer and status.
- [x] Add status `plan_id` using the existing safe ID format and null fallback.
  Status and plan must carry the same semantic ID. Keep schema version 1.
  After both boot results, allow sanitized STATUS on the existing cadence even
  with a corrupt/unreadable ledger. The blocked plan is `PLAN_INVALID`,
  `SESSION_LEDGER_INVALID`, has no cycles or validity and status availability
  remains offline. Existing BOOT/retained/event gates and journal/recovery
  guards remain. Test corrupt ledger with good tariff and explicit broker
  readiness, plus no publication during known broker outage or unfinished boot.
- [x] Node-RED Core File In emits both an error log and a normal correlated
  output when sendError is true. Consume the duplicate native error through
  one unwired scoped Catch `shadow-catch-file-read` for the four Shadow File In
  nodes (boot, ordinary readback, recovery read and recovery readback). Keep
  existing normal routing and diagnostics. No raw path/error or duplicate
  transaction reply. Controller runs native Node-RED boot checks.
- [x] Run TDD red/green, regenerate, run focused Node suites and commit task.
  Use Node 22 at `/tmp/ess-node22-hkrjnyww/node-v22.14.0-linux-x64/bin`.

### Task 2: Native price/plan comparison and readable diagnosis

**Files:** `home-assistant/ess-shadow-dashboard.yaml`, native custom template,
existing HA fixtures and a focused comparison test if needed. Controller owns docs.

- [x] Keep view path `ess-shadow-preise`, title it `Preise & Ladeplan`. Add a
  compact plan summary (fixed reason, next selected interval when verified,
  partial shortfall and no-cycle cases) with native alert styling and keep two
  native day tables. Both depend on status and plan. Keep main sections and
  existing detailed plan. Use per-day table `Zeit (Berlin) | Tibber EUR/kWh |
  Node-RED-Vorschlag`. Style selected rows/labels clearly in Markdown and
  keep normal rows compact. Actual charging stays in history.
- [x] Reuse existing freshness/schema/shape checks. Main plan may continue to
  support old producers with missing `plan_id`, but whenever an ID is supplied
  it must match and have the published valid form. Comparison requires explicit
  matching ID, fresh valid sources and known plan status/reason. Never mark
  planned actions from an old or mismatched plan. Keep prices independently.
  Treat known fresh invalid reason as a blocked plan even with null validity.
  Accept projected zero shortfall on a real partial plan as under 0.001 kWh.
  Localize `PRICE_GRAPHQL_UNAUTHORIZED`; expose incomplete published horizon
  until deadline as its own diagnostic without suppressing available prices.
- [x] Use absolute half-open intersections for tariff slots and validated cycles,
  exact clipped start/end and planned kW. Mark selected cycles distinct from
  no charging proposed. Beyond the verified deadline mark outside planning
  window. Invalid, stale and mismatched plans display unavailable. An explicit
  fresh infeasible plan can state its reason without showing quantities.
  Include current tariff interval only while clock < first future start, using
  published current price and cadence. Do not reuse it after the boundary.
  Preserve Berlin local day grouping and distinguish repeated clock times.
  Preserve detail on the main plan if there is no price horizon. If the
  matched plan price differs from a displayed tariff price, show both/flag it.
- [x] Test joined selection and clipped overlaps, current slot and boundary,
  DST, no accidental plan markers for missing/mismatched ID, stale/invalid
  and empty/partial plans, tomorrow missing, existing dashboard regressions.
  Run actual shipped Markdown/Jinja via full local Python suite and commit.

### Task 3: Package and verify locally

- [x] Provide optional `scripts/copy-shadow-services.mjs` to transfer 13
  Victron input bindings from exactly one existing Shadow tab by exact type
  and path, including remapped node IDs. Copy only service, serviceObj and
  same-path pathObj from those nodes into the clean generated artifact.
  Validate all matches and consistency across the eleven EVCS inputs before
  writing any output. Do not copy source functions, wire IDs, credentials or
  private broker configuration. Private output uses exclusive creation and
  restricted mode. A supervised import still requires site values and local
  credential checks. No calls to a server. Test complete remapped transfer,
  no config/credential copy, incomplete/mixed/duplicate bindings, and no
  overwrite. Explain the separately supervised same-ID update path.
- [x] Run full Node and Python suites, verify regenerated artifacts and
  protected hashes, review passive edges and match producer/consumer with
  synthetic fixtures. Prepare German quick start, checksums, and one archive
  outside the git repo containing Shadow flow and HA package, template, and
  dashboard. Verify extracted contents and report scope of local tests.
