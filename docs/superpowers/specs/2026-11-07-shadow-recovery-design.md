# Shadow recovery and useful diagnostics

Date: 2026-11-07. Base: cb88e4d. The operator explicitly asks for autonomous
local development from today's observations while away. This supplies the
instruction to proceed without further design/plan approval rounds. Existing
Subagent-driven preference and conservative accounting remain binding.

## Evidence, intent and boundaries

MQTT now delivers status to HA after correct broker authentication. Fresh
telemetry reports a connected CHARGED EV, meter4.54kWh, battery35%, minimum24%.
The durable schema2 record is sequence1, disconnected, null anchor, period ending
2026-11-02 07:00 Berlin, delivered0, previous meter11.35412883758545. The runtime
correctly refuses to reconstruct missing history: SESSION_RESTART_UNCERTAIN.
The operator has NOT supplied actual current-period total or charging history.

Saturday current prices disappear because full coverage to Monday07 is absent.
Local VM probes also reproduce dropped broker/HTTP/file/telemetry errors when
Core scopes/IDs are remapped but embedded source-ID strings are not.

All work stays inside the existing feature worktree, apart from temporary local
runtime/test artifacts and public documentation reads. No Cerbo, HA, plant MQTT,
LAN, deployment, live credentials, real session files, hardware test or push.
No new executor, Victron output, MQTT input, command topic or HA control entity.
Original flows.json and bounded flows-cerbo-test.json remain byte-identical.
All six site defaults stay null; no observed device IDs, site settings, passwords
or operator energy guesses enter the generated artifact.

## Approaches and decisions

Automatic reset, slot deletion and treating4.54 as a period total are rejected:
they erase evidence. Waiting for a new period alone is also insufficient.
A new ledger schema carrying permanent recovery permissions would expand migration
and replay risks. Chosen: explicit supervised, default-disabled, runtime-only
reconciliation while disconnected, plus a separately verified evidence audit.
The next process restart still requires reconciliation; old audit files are never
startup authorization. This preserves schema2 and existing observer semantics.

For imports, names/types as identity are fragile. Choose role-specific Core
scoped catch/status topology with generated constant roles/keys. For prices,
keep full-horizon planning strict and add separate current-display validity.

## Prices and status

normalizeTariff retains ok as full-horizon planning eligibility and adds currentOk.
A fully validated contiguous current-containing response with short horizon keeps
its sanitized intervals/price/age/coverage, currentOk:true, ok:false and
PRICE_HORIZON_INCOMPLETE. Earlier invalid/missing/stale data never yields a price.
The adapter retains sanitized results, re-evaluates current interval, freshness,
deadline coverage and fixed reason on every tick, and never promotes an initially
incomplete response to planning eligible without a fresh response. Projection
adds allowlisted tariff_reason. HTTP401/403, other HTTP, bad JSON and transport
failures get distinct fixed codes, never body/error text. Existing reason remains
session dominated. Current price can be visible while plan is invalid/offline.
Keep schema_version1, eleven discovery entities, exact topic allowlist, TTLs and
publication rates. Negative/zero valid prices remain displayable. Associate all
eleven existing entities with one software device via device metadata:
identifiers:['ess_control_cerbo_shadow'], name:'Cerbo ESS + EV Shadow',
manufacturer:'ESS_control', model:'Passive ESS/EV planner'. Existing unique IDs
and config topics stay unchanged. Current source lacks device metadata, which
explains why entity discovery alone does not create a grouped Shadow device.

## Import-safe error paths

Use separate scoped Core status/catch ingresses for broker, HTTP, ordinary ledger,
and each telemetry key. Roles are constants in their downstream Function nodes,
not inferred from input names, types or IDs. Preserve correlation of HTTP and
file generation/requestId/filename, pre-runtime broker state, outage cancellation,
deduplication, boot barrier and immediate input invalidation. Unknown envelopes
cannot select a different role. Test remapped graphs, not string substitutions
inside Function source. No claim that deployed IDs have been inspected.

## Supervised reconciliation protocol

New pure session-recovery.mjs owns a bounded deterministic reducer. No filesystem
or hardware access. Adapter executes its authorized file effects only.

Local operator facts default disabled/null: enabled, windowId, sourceSequence,
deliveredKwh, operatorReference, evidenceReference, backupReference, attemptId,
confirmCompleteHistory:false, confirmBackupSaved:false. attemptId is exactly32
lowercase hex; references are bounded nonempty text. The operator attests the
complete period total through the disconnected cutover, including old tails.
This is an explicit human assertion, not a fact proved by telemetry. Require
current window and source sequence exact, total finite/nonnegative, no same-period
decrease below committed energy, physical period plausibility, source valid and
not future, no ordinary I/O/proposal, and only SESSION_RESTART_UNCERTAIN.
Corrupt/conflicting slots and unrelated faults cannot be reconciled here.

Manual PREVIEW starts a new attempt and fresh evidence collection. Require all13
telemetry values valid/fresh (<=30s); actual status0/disconnected; measured current,
total power and all phase powers exactly0. Set/max-current are not measured load.
Collect two independent E/T receipt pairs after PREVIEW, with increasing revisions
and timestamps and identical nonnegative energy/time. Timer may be nonzero and
must never become a fabricated wall-clock anchor. Status must be freshly renewed.
Record EVERY relevant sample synchronously in the router before ordinary restart
logic drops its events. Any reconnect, value excursion/return, invalid reading,
time rollback, stale evidence, config/window/generation change permanently
invalidates this attempt. Default60s attempt lifetime includes all stages.

Builder-check decisions: cutover is the second independent stable E/T pair;
freeze its max(status,energy,time) receipt time, each proof receipt and the
global sample revision watermark in candidate/audit. Frozen proof itself must
stay <=30s old through activation; later identical receipts do not extend it.
Latest all13 samples must also remain valid/fresh. Value-excursion pinning applies
to status, session energy/time, measured current/total/three phase powers only.
Valid SoC, minimum-SoC, mode, set/max-current changes are allowed; invalidity of
any input or a site-config change still aborts. Preserve a bounded128-event
post-cutover E/T/status queue independently of the old observer; overflow aborts.
Successful seed uses frozen proof samples and used-revision watermarks, serial
high-water >=all captured revisions, and replays that queue. Thus no receipt is
silently erased or reused to establish a false new identity.
Input-red/catch events also increment a monotonic runtime inputFaultSerial;
recovery pins this epoch, so a fault followed by healthy samples cannot vanish
between guards. This avoids embedding the full reducer in every status adapter.

Read both current slots and an audit destination through correlated Core binary
file-in requests. Preserve original raw bytes/base64 or null for missing. Require
decoded selection equals runtime record/slot and both siblings valid/missing.
Audit destination must explicitly be absent; an existing file always rejects.
Bound each source file to16KiB and the envelope to128KiB. PREVIEW never writes.
Its frozen proposal binds exact source/candidate/facts/evidence/paths/generation.

Manual APPLY consumes one ready proposal, rechecks current facts/proof and writes
audit FIRST. Path is fixed prefix + '-recovery-' + attemptId + '.json', not an
operator-supplied path. Audit includes both original raw slots, selected record,
candidate bytes/slot, declared facts and proof, as an INTENDED reconciliation,
not a false completed activation. Reject path collisions and preserve audits.
Under the already-required single instance/no other file writers assumption,
serialized absence check plus overwrite is accepted; Core nodes do not provide
exclusive-create protection against a concurrent external writer. Document this
limit rather than claim no-clobber/fsync/hard-power-loss durability.

Only correlated exact closed-file raw-byte audit readback can authorize the
inactive ledger write. Candidate remains schema2, sequence old+1, current window,
attested total, observed stable meter, connected:false, null anchor, fresh
disconnectedAt and cutover updatedAt. No inferred extra delta is added.
After exact ledger readback track actual committed record even if late evidence
has invalidated activation. Clear the runtime restart gate only if both exact
acks and all unchanged fresh guards succeed. Seed initialized live disconnected
observer continuity with accepted samples/revisions; retain all post-cutover
events. Subsequent replug still needs existing reset/anchor/two-pair proof.
After any later restart, existing restart uncertainty remains intact.

Write serialization must survive config-only redeploys: keep one bounded shared
write fence in flow context outside rt (not cleared by initialize) for ordinary
and recovery writes. Preserve the whole outstanding recovery reducer owner there
too, so old callbacks can settle issued state without activating a new runtime.
Flow context remains data-only; never store callable dispatcher closures there.
Embedding the same pure reducer source in router/driver/planner is allowed;
it remains one authoritative implementation, not13 input-handler copies.
Acquire before emitting a write; no second writer may run
until its exact correlated raw readback. Errors keep an unknown-outcome fence
closed rather than silently allowing retries. An old-generation exact callback
may settle its own fence but cannot activate or initialize the new runtime;
invalidate current ledger readiness so a fresh boot/source read is required.
Operator-config Function initialization increments a separate config version,
included in the recovery fingerprint even for modified-node-only redeploys.
Already-issued callbacks must still be processed for actual committed state,
even when an attempt is failed/expired; no new PREVIEW may discard pending I/O.

Expose bounded recovery phase/reason in context and optionally status as fixed
allowlisted recovery_status/recovery_reason, never free-form operator references.
Manual PREVIEW/APPLY Injects have once:false and repeat:''; no boot/repeat path
may call them. No remote control path or hardware effect exists.

## Verification and handoff

TDD for Saturday price visibility with unusable plan; all imported-ID branches;
the observed old disconnected record; missing/false attestations; connected EV;
invalid/freshness/rollback/physical/sequence checks; independent pairs; zero-load;
audit ordering/collisions; stale/wrong/binary callbacks; reconnect-return during
both issued writes; config/deadline/redeploy changes; successful single activation;
normal later reconnect; crash/restart still gated. Every invalid attempt remains
unusable and preserves evidence. No changed ordinary accounting tests are erased.

Run full local verify, graph capability/hashes/deterministic checks and fresh
task/final reviews. Update runbooks with exact operator inputs, required backup,
unplugged supervised cutover, preview/apply, replay/crash outcomes and unknown
history refusal. Ship no actual reconciliation values. Distinguish an improved
local build from unperformed installation acceptance; no device deployment.
