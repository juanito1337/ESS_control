# Shadow recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the observed passive-test blockers into useful diagnostics and a safe, explicitly supervised reconciliation workflow.

**Architecture:** Preserve conservative schema2 accounting and hardware-free Shadow operation. Separate current-price display from planning eligibility, bind error roles through Core topology, and add a pure recovery reducer behind default-disabled manual controls and correlated evidence-first persistence.

**Tech Stack:** Native ESM, Node22, node:test, generated Core/Victron Node-RED JSON.

**Spec:** docs/superpowers/specs/2026-11-07-shadow-recovery-design.md

## Global Constraints

- Local work only. No Cerbo, HA, plant MQTT, LAN, deployment, live credentials, real session files, hardware test or push.
- Worktree `/home/jan/Dokumente/ESS_control/repository/.worktrees/cerbo-test-flow`, branch `feature/cerbo-test-flow`, base cb88e4d.
- Original flows.json SHA256 `90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db` and bounded artifact SHA256 `86285b6c833414a7a4d951db6fc7e8d4b81988b78724543b71ea47549d2c6515` stay unchanged.
- Shadow remains zero hardware writers, zero MQTT inputs, zero command topics and eleven display-only HA discovery entities. Site and recovery defaults stay null/disabled; no real IDs, site values, secrets or guessed energy.
- Preserve schema2, existing restart/tail/counter/window/physical limits, four existing ordinary publication/IO guards and fixed MQTT allowlist. Recovery is NOT startup authorization and never repairs corruption.
- Product rules remain10kWh per mobility window, next weekday07:00 Europe/Berlin, <=EUR0.30/kWh, integer6–16A, <=11kW.
- Node22 bin `/tmp/ess-node22-hkrjnyww/node-v22.14.0-linux-x64/bin` (official SHA verified). Use apply_patch for hand edits, builders for JSON. No new dependencies. Commit with per-command `Codex <codex@local>` identity, not global Git config.
- TDD covering real behavior before production edits; focused iterations, full npm run verify once before task commit. No agents spawned by implementers/reviewers.

## Review Focus

- Old-window/disconnected source is not permission to invent a fresh balance or unlock after a restart; Task3/4 prove default denial and next-restart denial.
- Excursion then return during audit or ledger write must not disappear; Task3/4 capture every input before ordinary observer processing and preserve issued I/O.
- Remapped IDs and forged role/key fields must not silently change broker/error handling; Task2 tests topology routing and one-to-one remaps.
- Current-price display must not turn incomplete/invalid/stale tariffs into usable plans; Task1 exercises incomplete weekend, malformed future entries, expiry and later full refresh.
- Changed config/window/generation and stale/wrong-byte callbacks must never activate a frozen recovery; Task3/4 verify each stage and track actual committed candidate without false release.

## Task 1: Independent current-price diagnostics

**Files:** src/ess-shadow/tariff.mjs, src/ess-shadow/mqtt-payload.mjs, scripts/build-ess-shadow-flow.mjs, flows-ess-shadow.json; tests/ess-shadow-time-tariff.test.mjs, tests/ess-shadow-mqtt-payload.test.mjs, tests/ess-shadow-flow-structure.test.mjs.

**Interfaces:** normalizeTariff keeps ok as full planning eligibility and adds currentOk to all results. On a fully validated short horizon preserve intervals/currentPrice/fetchedAtMs/ageMs/coverageEndMs with currentOk:true, ok:false, PRICE_HORIZON_INCOMPLETE. Add only sanitized allowlisted tariff_reason to status. Keep planner strict. Retain sanitized failure results, tick freshness/current-interval diagnostic and current price independent of session state. Fixed new codes PRICE_HTTP_UNAUTHORIZED (401/403), PRICE_HTTP_ERROR (other non200), PRICE_JSON_INVALID and PRICE_TRANSPORT_ERROR; never propagate upstream body/status/error text. Stale generations/requests cannot change either price or reason.

Discovery also adds shared software-device metadata to all existing eleven entities: identifiers:['ess_control_cerbo_shadow'], name:'Cerbo ESS + EV Shadow', manufacturer:'ESS_control', model:'Passive ESS/EV planner'. Preserve every existing unique ID/config topic/entity count. This corrects observed missing device grouping; no control entity is added.

- [ ] RED: Saturday2026-11-07T13:04:38.259Z today/tomorrow data ending2026-11-08T23:00Z must show current price/age but remain ineligible for Monday2026-11-09T06:00Z deadline. Under restart uncertainty keep session reason, invalid plan and empty cycles while exposing tariff_reason.
- [ ] RED: missing/GraphQL/home-count/invalid-value/gap/mixed cadence/future time/stale data suppress price; negative/zero valid prices work. Tick advances current interval, expires price, detects uncovered now. Auth/HTTP/JSON/transport failures erase old usable data with fixed codes. Spoofed codes/objects cannot leak text or alter allowlist/entity count.
- [ ] RED: all11 discovery payloads reference one valid named software device while existing unique IDs/topics/count stay unchanged; no control entity or extra publish topic.
- [ ] Implement minimal normalization, adapter and projection changes. Preserve HTTP credentials/request provenance and all planner checks. Update only obsolete expectations justified by independent display semantics.
- [ ] Regenerate shadow, focused then full verification, commit and report RED/GREEN evidence and current public contract.

## Task 2: Import-safe scoped error and status adapters

**Files:** scripts/build-ess-shadow-flow.mjs, optional focused scripts/ess-shadow-status-adapters.mjs, flows-ess-shadow.json, tests/ess-shadow-flow-structure.test.mjs and a focused new import test/helper if needed.

**Interfaces:** Replace embedded source-ID dispatch with role-specific reducers fed solely by scoped Core status/catch nodes. Each telemetry role/key is generated as a constant; no incoming role/key/name/type chooses its authority. Preserve pending HTTP and file generation/request/path checks. Broker works before runtime, after invalid boot, on reconnect/outage/dedup. Normal readback/boot file nodes retain their normal correlated error output. Existing IDs can be retained where their role remains coherent; no compatibility shim that trusts arbitrary source IDs. Document new reducer/node IDs in report for Task4 to extend safely.

- [ ] RED: bijectively remap every graph node/config ID, z/wires/broker/scope without touching Function strings. Route real Core-shaped envelopes through intended scopes; broker green updates/announces, matching HTTP catch clears pending price, matching ledger catch invalidates I/O, all13 telemetry red/error messages invalidate exact key.
- [ ] RED: wrong/stale HTTP/file identity does nothing, duplicate broker greens do not flood, outage before init survives, foreign source is rejected by topology, payload role/key cannot switch roles. Exercise original graph as well as remapped graph.
- [ ] Implement scoped topology and shared generated reducer code without verbatim branch duplication. Do not infer role from editable node name or source type. Preserve sanitization, rates and capabilities.
- [ ] Build, focused then full verify, commit/report with remap reproduction and generated topology contract.

## Task 3: Pure supervised recovery transaction

**Files:** create src/ess-shadow/session-recovery.mjs and tests/ess-shadow-session-recovery.test.mjs. No builder integration or changes to ordinary ledger/observer algorithms in this task.

**Interfaces:** export createRecoveryState(), transitionRecovery(state,event,context) returning {state,effects,committed,activated}, and seedRecoveredObserver(recoveryState). State exposes phase/reason; adapter treats all other fields as private. Effects are bounded READ_FILE or WRITE_FILE descriptors with purpose, filename, requestId, generation and bytes for writes. committed is null or {record,slot}; activated is boolean. seedRecoveredObserver returns null unless reducer state represents successful activation; otherwise constructs the ordinary observer seed from frozen proof/high-water marks and post-cutover events. It never grants startup authorization. Use existing pure ledger/observer/telemetry/config/time-grid helpers as needed; report exact ESM bindings for embedding. Function-sandbox compatibility: only standard ECMAScript globals and Buffer, no fs/crypto/structuredClone or global clock reads.

Context contains nowMs,generation,window,prefix,config,configFingerprint,ledger:{ready,record,slot},sessionReason,observerFault,ordinaryIoPending,ordinaryProposalPending,samples. config is the validated site config consumed by existing normalizeTelemetry; reuse that validator rather than duplicate all13 validation semantics. SAMPLE event contains key,value,observedAtMs,revision. Other events PREVIEW/APPLY carry operator facts, FILE_RESULT carries purpose/requestId/generation/filename/payload(Buffer)/errorCode, TICK checks expiry/freshness. Operator fields are enabled,windowId,sourceSequence,deliveredKwh,operatorReference,evidenceReference,backupReference,attemptId,confirmCompleteHistory,confirmBackupSaved. References are1–128chars; attemptId exactly32 lowercase hex; lifetime60s; source bytes<=16KiB each; audit<=128KiB. Current period total <=26*(nowMs-windowStartMs)/3600000+0.01 and not below same-period committed amount. Reject future/inconsistent source periods and sequence overflow.

Cutover is the second stable independent E/T pair: frozen max(S,E,T) timestamp, frozen proof receipts and global revision watermark. Frozen proof itself must remain <=30s old through activation (identical later receipts do not renew); latest all13 samples must also be fresh. Pin values of S/E/T plus measured current/total/phase powers only; valid SoC/minSoC/mode/set/max-current changes are allowed. Keep a separate bounded128-event post-cutover S/E/T queue; overflow aborts. Seed observer from frozen proof with used-revision watermarks and serial high-water, replaying this queue rather than dropping it.

Context additionally supplies inputFaultSerial (safe nonnegative integer). Pin it from PREVIEW onward: any change permanently invalidates the attempt even if latest telemetry is healthy again. Task4 increments it synchronously in every telemetry-role red/catch handler before deleting/replacing samples. No reducer state is mutated by those handlers.

- [ ] RED with real observed old record and current connected CHARGED4.54: never recover/default values cannot create a proposal. Test null/false/unknown keys, invalid references/IDs/totals, wrong window/sequence, corruption, no valid source, ordinary IO/proposal, unrelated fault and unsupported reason.
- [ ] RED independent post-PREVIEW stable E/T proof, all13 valid/fresh samples, status0 and measured zero current/total/all-phase power. No fabricated anchor. Reused receipt/tick/readback cannot create pairs. Any invalid/changed/rollback/future/stale/reconnect-return sample latches attempt failure even before context replacement.
- [ ] READ_SOURCE preserves both raw slots/null and validates decoded selection equals runtime source. Audit path prefix+'-recovery-'+attemptId+'.json' must return explicit ENOENT; existing/corrupt/unreadable destination rejects. Preview makes no writes. Ready proposal freezes all bytes/facts/evidence/correlation.
- [ ] APPLY consumes once; audit bytes verified before ledger write; slot bytes verified before activation. Test wrong phase/id/gen/path/bytes, duplicate/stale callbacks, audit collision/error, ledger error, expiry/config/window changes and every boundary excursion during each issued write. Never cancel issued I/O; exact ledger ack reports committed actual record even if activation fails.
- [ ] Failed/expired attempt retains its issued write ticket. A new PREVIEW cannot replace it; a later exact ledger acknowledgment is still consumed for committed state, never activation. Read-only source probes may be abandoned with stale IDs ignored. This contract lets Task4 retain cross-deploy write responsibility without modifying private reducer fields.
- [ ] Success returns schema2 sequence+1 current-window disconnected/null-anchor record with attested sum and stable current meter (no added delta), plus seed only after both proofs. New process/observer still restart-gated. Later ordinary reconnect still counts exactly once and rejects unknown tails.
- [ ] Implement minimal pure reducer with bounded state/effects; no external IO, secrets, hardware, global clocks or audit-as-startup-authorization. Run focused/full verify; commit and report exact adapter contract/examples.

## Task 4: Manual recovery controls and exact file adapter

**Files:** scripts/build-ess-shadow-flow.mjs, create scripts/ess-shadow-recovery-adapter.mjs for generated adapter code and optionally scripts/ess-shadow-write-fence-adapter.mjs for the shared generated fence helpers, extend scripts/ess-shadow-status-adapters.mjs for input-fault epoch/fence handling, flows-ess-shadow.json, src/ess-shadow/mqtt-payload.mjs if fixed recovery status fields needed; new tests/ess-shadow-recovery-flow.test.mjs and existing graph/projection tests.

**Interfaces:** Consume Task3 API and Task2 scoped topology. Add one local operator Function with disabled/null facts, manual PREVIEW/APPLY injects once:false/repeat:'', and dedicated binary reader/Core overwrite writer/readback adapter nodes. Only reducer-authorized paths/bytes are emitted. Real SAMPLE events synchronously call recovery reducer in router BEFORE observer records/drops them; no deferred message path may erase excursions. Planner ticks/checks freshness; block ordinary I/O and all usable plans while recovery is active. Adapter contexts fingerprint validated site config and current operator facts. No edit/redeploy between PREVIEW and APPLY is necessary. Emit only bounded fixed recovery phase/reason to context/optional status; never operator references to MQTT/debug.

- [ ] RED shipping VM scenario for observed old ledger: defaults/connected car cannot write; operator config + fresh unplugged stable pairs produce read-only preview; source and absent-audit callbacks required; APPLY audit-before-ledger-before-activation exact pipeline.
- [ ] RED full file failures, collisions, stale/replayed callbacks, config/generation/window/expiry and reconnect/change-return during audit or ledger IO. Actual committed candidate is tracked if activation invalidates; no usable plan, no invented history. Restart after every boundary stays gated and ignores audit as permission.
- [ ] RED config-only redeploy during any issued ordinary/recovery write: shared flow-context fence survives rt initialization, blocks competing writes, and settles only on its own exact callback. Old-generation settlement invalidates new runtime ledger readiness and cannot activate it. Unknown write outcomes retain the fence. Changing only the operator-config node increments a fingerprint version and blocks activation even if main rt generation did not change. Failed/expired attempts retain outstanding I/O; new PREVIEW cannot discard it.
- [ ] Keep the bounded outstanding recovery reducer owner outside rt together with the shared fence; route old callbacks to that owner using current context guards, never initialize/activate the new runtime from them. Do not inspect/mutate private reducer fields. Existing normal file error/readback handling may settle only its own exact lease, with stale-generation ledger invalidation.
- [ ] Keep context data-only, never store dispatcher functions/closures. It is acceptable to embed the one pure reducer source in router/driver/planner for synchronous guards; do not copy it to13 status adapters.
- [ ] RED original/remapped topology, no extra subscriptions/controls/hardware, no automatic manual inject, no raw references/errors/secrets in output. Successful reconciliation plus future genuine reconnect adds once; unchanged samples create no duplicate write. Keep ordinary IO and previous accounting tests.
- [ ] RED input red/catch followed by a healthy sample before readback still blocks activation: increment shared rt.inputFaultSerial in every fixed telemetry role, include it in reducer context and never restore it with latest-value replacement. Do not embed the whole recovery module in13 role adapters.
- [ ] Implement adapter using Task3 report contract; keep one authoritative reducer and avoid semantic duplication. Add the shared write fence outside rt for every ordinary/recovery write (context ordinaryIoPending reflects unrelated leases). Regenerate artifact; focused/full verify, commit/report hashes/capabilities/limits.

## Task 5: Updated operator handoff and release evidence

**Files:** ESS_SHADOW.md, README.md, CERBO_TEST.md (current handoff link/date wording only), create SHADOW_RECOVERY.md and TEST_RUN_2026-11-07.md. Existing dated handoffs remain historical. No product code in this task.

- [ ] Describe proven Nov7 MQTT/telemetry observation and unperformed hardware/price/recovery acceptance. Explain legacy offline versus telemetry/process connectivity, tariff_reason/current-only price, and why weekend prices may not cover Monday07.
- [ ] Evergreen README/ESS_SHADOW/CERBO_TEST point to the new handoff without stale "morgen" claims. Distinguish user's observed OLD deployed Shadow connectivity from the NEW local build's unperformed installation acceptance; do not claim no passive observation ever happened or that new changes are already deployed.
- [ ] Give exact supervised recovery steps, all required operator facts (unknown today), independent backup of BOTH slots and any existing audits, fresh unplugged/zero-load proof, PREVIEW/APPLY, audit collision/partial commit/restart outcomes, and explicit single writer/no-clobber/fsync limits. No slot deletion/edit/path workaround, unknown-history zeroing or blind rollback. Recovery disabled by default.
- [ ] Provide safe upgrade instructions preserving configured/disabled tabs, services and credentials, no duplicate instance, no whole flows.json replacement. Explain role-scoped adapters tolerate import renumbering and tests remain local. Credentials/pub-only ACL and HA read-only topic rights still require supervised setup; shared existing HA integrations cannot be broken to enforce global readonly.
- [ ] Record final actual verify count, hashes, deterministic artifact checks, hardware/MQTT/discovery inventory and remaining installation checks. Current artifact path local/not pushed; do not claim deployment or current source timer semantics validation.
- [ ] Full verification and diff checks; commit docs with permanent evidence suitable after scratch cleanup.

## Final gate

Fresh whole-change review against spec after task gates; one consolidated final
fix wave and one scoped re-review if needed. Root fresh verification and capability
checks before completion. Keep branch/local files for user; no merge/push/deploy.
