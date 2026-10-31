# Cerbo GX Test Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Einen eigenständigen, standardmäßig schreibfreien Node-RED-Flow erzeugen, der reale Tibber- und Cerbo-Daten prüft und nach zweifacher manueller Freigabe einen auf fünf SoC-Punkte und 15 Minuten begrenzten Mindest-SoC-Ladetest ausführt und sicher zurücksetzt.

**Architecture:** Reine ECMAScript-Module kapseln Konfiguration/Journal, Tibber-Preisnormalisierung und den ereignisgesteuerten Controller. Ein deterministischer Generator bettet diese geprüfte Logik in einen importierbaren Node-RED-Flow aus Core- und Victron-Nodes ein; das bestehende `flows.json` bleibt unverändert. Ein Zwei-Slot-Journal unter `/data` wird vor jedem Hardwarebefehl geschrieben und zurückgelesen.

**Tech Stack:** Node.js 22 (nur Entwicklung, keine npm-Abhängigkeiten), `node:test`, ECMAScript modules, Node-RED Core nodes, Victron Node-RED palette, JSON/GraphQL.

**Spec:** `docs/superpowers/specs/2026-10-31-cerbo-test-flow-design.md`

## Global Constraints

- `flows.json` bleibt byteidentisch mit SHA-256 `90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db`.
- Das Importartefakt heißt exakt `flows-cerbo-test.json`; es enthält keine Tokens, Site-IDs oder sonstigen Geheimnisse.
- Zulässige Laufzeitabhängigkeiten auf dem Cerbo sind ausschließlich Node-RED-Core-Nodes und die mit Venus OS Large gelieferte Victron-Palette.
- Repository-Default ist `ALLOW_LIVE_WRITES=false`; Deploy ohne gültige pending Session darf keinen Hardwarewert schreiben.
- Es existiert genau ein physischer Ausgang: `victron-output-ess` auf `/Settings/CGwacs/BatteryLife/MinimumSocLimit`; kein `initial`-Wert.
- Es gibt keine BatteryLife-State-, Grid-Setpoint-, Lade-/Entladestrom-, Wechselrichtermodus- oder Relaisausgabe.
- `MAX_SOC_INCREASE` ist hart auf `1..5` Prozentpunkte und `LIVE_TEST_MINUTES` hart auf `1..15` Minuten begrenzt; lokale Konfiguration darf nur kleinere Werte wählen.
- Die Fünf-Punkte-Grenze bezieht sich auf das gemessene Batterie-SoC; der auszugebende ganzzahlige Zielwert wird abgerundet und überschreitet niemals `floor(startSoC + MAX_SOC_INCREASE)`.
- Jeder erstmalige Testschreibbefehl folgt auf bestätigte Persistenz einer gültigen `restore_pending`-Session. Ein Recovery-Schreibbefehl ist nur aus einer solchen Session erlaubt.
- Ein konkurrierender Mindest-SoC-Wert, der weder Ziel noch Baseline ist, stoppt weitere Writes und verlangt manuelle Klärung.
- Build und Tests haben keine npm-Abhängigkeiten und müssen mit Node.js `>=22.0.0` laufen.
- Falls kein Node installiert ist, wird für die Ausführung ausschließlich das offizielle Linux-x64-Archiv Node.js `v22.14.0` nach `/tmp/codex-node-v22.14.0` geladen und anhand der offiziellen `SHASUMS256.txt` geprüft; es erfolgt keine Systeminstallation.
- Jeder Task folgt Red-Green-Refactor, endet mit vollständigem Testlauf und eigenem Commit sowie anschließendem Spec- und Code-Review.

## Review Focus

1. **Teilweise geschriebene oder verspätet eintreffende Journal-Slots:** Der höchste vollständig gültige Datensatz gewinnt; ein einzelner kaputter Slot darf Recovery nicht verhindern. Abgedeckt in Task 1 durch `selectLatestJournal`-Sequenz- und Korruptionstests.
2. **Gebrochene/mehrdeutige Tibber-Antwort bei HTTP 200:** GraphQL-Fehler, mehrere Homes und widersprüchliche Duplikate sperren Live-Betrieb, ohne Token/Authorization zu protokollieren. Abgedeckt in Task 2 und Task 4.
3. **Bruchteilige SoC-Messung an ganzzahligem ESS-Ausgang:** Das Ziel wird abgerundet und bleibt innerhalb fünf Prozentpunkten. Abgedeckt in Task 3 durch `55.7% -> höchstens 60%`.
4. **Uhrsprung oder Neustart während eines Tests:** Vorwärts-Sprung löst Restore aus, Rückwärts-Sprung führt fail-closed zu Restore/Fault und darf keine Laufzeit verlängern. Abgedeckt in Task 3.
5. **Generatorregression mit Auto-Write oder Output-Initialwert:** Strukturelle Graphprüfung erzwingt Guard/Controller/Journal auf jedem Ausgangspfad, genau einen erlaubten Writer und keinen Initialwert. Abgedeckt in Task 4.

---

## Roadmap

| Task | Entwicklungsprompt | Ergebnis |
| --- | --- | --- |
| 1 | Sichere Konfiguration und Zwei-Slot-Journal | Getestete fail-closed Grundlagen |
| 2 | Tibber-Preise normalisieren und günstige Fenster wählen | Stunden-/Viertelstunden-fähige Preisentscheidung |
| 3 | Ereignisgesteuerten Lade-Testcontroller implementieren | Geprüfter Arm/Charge/Restore-Zustandsautomat |
| 4 | Deterministischen Node-RED-Flow generieren | Importierbares `flows-cerbo-test.json` |
| 5 | Cerbo-Runbook und vollständige Verifikation | Sichere, nachvollziehbare Testanleitung |

### Task 1: Sichere Konfiguration und Zwei-Slot-Journal

**Entwicklungsprompt:**

> Implementiere ausschließlich die Konfigurationsvalidierung und das Zwei-Slot-Journal gemäß Design. Arbeite testgetrieben, verwende keine Fremdpakete, schreibe keine Flow-Datei und fasse `flows.json` nicht an. Alle Fehler müssen fail-closed sein und dürfen Geheimnisse nicht wiedergeben.

**Files:**
- Create: `package.json`
- Create: `src/cerbo-test/config-journal.mjs`
- Create: `tests/config-journal.test.mjs`

**Interfaces:**
- Produces: `DEFAULT_CONFIG: Readonly<NormalizedConfig>` mit leeren Secrets, `allowLiveWrites:false`, `maxPriceEurPerKwh:null`, Ziel `60`, Max-SoC-Anstieg `5`, Testdauer `15`, günstiges Fenster `60`, Horizont `12`, SoC-Alter `60`, Preisalter `600`, Journalpräfix `/data/home/nodered/.node-red/ess-cerbo-test-state`.
- Produces: `validateConfig(raw: object) -> { config: NormalizedConfig, errors: string[], liveReady: boolean }`.
- Produces: `redactSecrets(value: unknown, secrets: string[]) -> string`.
- Produces: `createPendingRecord(input) -> JournalRecord` und `createCompletedRecord(previous, sequence) -> JournalRecord`.
- Produces: `decodeJournalSlot(raw: string|null, slot: "a"|"b") -> SlotResult`.
- Produces: `selectLatestJournal(a: SlotResult, b: SlotResult) -> { kind: "none"|"valid"|"invalid", record?: JournalRecord, slot?: "a"|"b", errors: string[] }`.
- Produces: `nextJournalSlot(current: "a"|"b"|null) -> "a"|"b"`.
- Journal schema: `{schemaVersion:1, sequence, status:"restore_pending"|"completed", sessionId, baselineMinSoc, targetSoc, startedAtMs, deadlineMs, restoreAttempts}`; alle Zahlen endlich, SoC `0..100`, Sequenz/Zeiten nicht negativ, Deadline nach Start.

- [ ] **Step 1: Provisioniere die lokale Node-Testlaufzeit ohne Systeminstallation**

Run:

```bash
node --version
```

Expected in this workspace: command missing. Download the official `node-v22.14.0-linux-x64.tar.xz` and `SHASUMS256.txt` from `https://nodejs.org/dist/v22.14.0/`, verify the archive with `sha256sum -c`, extract to `/tmp/codex-node-v22.14.0`, and use `/tmp/codex-node-v22.14.0/bin/node` for all following commands. Record `v22.14.0` in the task report.

```bash
curl -fsSLo /tmp/node-v22.14.0-linux-x64.tar.xz https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz
curl -fsSLo /tmp/node-v22.14.0-SHASUMS256.txt https://nodejs.org/dist/v22.14.0/SHASUMS256.txt
cd /tmp
sha256sum -c --ignore-missing node-v22.14.0-SHASUMS256.txt
mkdir -p /tmp/codex-node-v22.14.0
tar -xJf /tmp/node-v22.14.0-linux-x64.tar.xz -C /tmp/codex-node-v22.14.0 --strip-components=1
/tmp/codex-node-v22.14.0/bin/node --version
```

Expected: checksum line ends in `OK`; final output is `v22.14.0`.

- [ ] **Step 2: Schreibe die fehlschlagenden Konfigurations- und Journaltests**

Create tests named:

```js
test('defaults are passive and incomplete for live mode', () => {
  const result = validateConfig({});
  assert.equal(result.config.allowLiveWrites, false);
  assert.equal(result.liveReady, false);
  assert.match(result.errors.join(' '), /MAX_PRICE_EUR_PER_KWH/);
});

test('hard safety limits reject rather than clamp unsafe values', () => {
  const soc = validateConfig({ ...otherwiseValidLiveConfig, MAX_SOC_INCREASE: 6 });
  const time = validateConfig({ ...otherwiseValidLiveConfig, LIVE_TEST_MINUTES: 16 });
  assert.match(soc.errors.join(' '), /MAX_SOC_INCREASE/);
  assert.match(time.errors.join(' '), /LIVE_TEST_MINUTES/);
});

test('one corrupt journal slot does not hide the newest valid slot', () => {
  const selected = selectLatestJournal(corruptA, validBSequence2);
  assert.equal(selected.kind, 'valid');
  assert.equal(selected.record.sequence, 2);
});

test('two corrupt slots fail closed', () => {
  assert.equal(selectLatestJournal(corruptA, corruptB).kind, 'invalid');
});
```

Also cover missing slots, completed versus pending records, out-of-order sequences, equal-sequence disagreement, invalid bounds, deterministic slot alternation, and redaction of token and `Authorization` values.

- [ ] **Step 3: Führe Task-1-Tests aus und bestätige den richtigen RED-Fehler**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/config-journal.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/cerbo-test/config-journal.mjs`, not a syntax or toolchain error.

- [ ] **Step 4: Implementiere die minimalen Konfigurations- und Journalfunktionen**

Create `package.json` with `private:true`, `type:"module"`, scripts `test`, `build`, and `verify`, and no dependencies. Implement exactly the interfaces above. Never include a rejected secret value in an error string.

- [ ] **Step 5: Führe Task-1- und Gesamttests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --test tests/config-journal.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
```

Expected: all Task-1 tests PASS; full suite has zero failures.

- [ ] **Step 6: Committe Task 1**

```bash
git add package.json src/cerbo-test/config-journal.mjs tests/config-journal.test.mjs
git -c user.name=Codex -c user.email=codex@local commit -m "feat: add Cerbo safety configuration and journal"
```

### Task 2: Tibber-Preisnormalisierung und günstige Fenster

**Entwicklungsprompt:**

> Implementiere die reine Tibber-Preislogik testgetrieben. Unterstütze Stunden- und Viertelstundenintervalle über absolute `startsAt`-Zeitpunkte, behandle DST und unvollständige Horizonte explizit und gib nur strukturierte Sperrgründe aus. Keine Netzwerkaufrufe, Node-RED-Nodes oder Hardwarelogik in diesem Task.

**Files:**
- Create: `src/cerbo-test/price.mjs`
- Create: `tests/price.test.mjs`

**Interfaces:**
- Consumes: `NormalizedConfig` from Task 1.
- Produces: `buildTibberRequest(config: NormalizedConfig) -> { method:"POST", url:string, headers:object, body:object }`.
- Produces: `evaluateTibberPrices(payload: object, config: NormalizedConfig, nowMs: number, fetchedAtMs: number) -> PriceEvaluation`.
- `PriceEvaluation`: `{ok, errors, homeId, intervalMinutes, horizonComplete, currentInterval, selectedIntervals, nextCheapInterval, cheapNow, currentPrice, fetchedAtMs}`.
- Each interval: `{startMs, endMs, total}` with finite `total` and allowed duration 15 or 60 minutes.
- `ok` means parsable/selectable data; live eligibility remains a controller decision requiring complete horizon, current selected interval, configured max price and fresh data.

- [ ] **Step 1: Schreibe fehlschlagende Preislogiktests**

Create named tests asserting:

```js
test('selects sixty cheapest minutes from hourly prices', () => {
  const result = evaluateTibberPrices(hourlyPayload, config, nowMs, nowMs);
  assert.equal(result.intervalMinutes, 60);
  assert.equal(result.selectedIntervals.length, 1);
});

test('selects four quarter-hour intervals for sixty minutes', () => {
  const result = evaluateTibberPrices(quarterHourPayload, config, nowMs, nowMs);
  assert.equal(result.intervalMinutes, 15);
  assert.equal(result.selectedIntervals.length, 4);
});

test('requires an explicit home id when Tibber returns multiple homes', () => {
  assert.equal(evaluateTibberPrices(multiHomePayload, configWithoutHome, nowMs, nowMs).ok, false);
});
```

Also cover 23-/25-hour local days using absolute times, missing `tomorrow`, incomplete lookahead, equal duplicate intervals, conflicting duplicates, a gap, overlap, string/NaN-equivalent prices, GraphQL `errors` with HTTP-200-shaped payload, price exactly at the configured maximum, and no secret text in returned errors.

- [ ] **Step 2: Führe Preislogiktests aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/price.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/cerbo-test/price.mjs`.

- [ ] **Step 3: Implementiere `buildTibberRequest` und `evaluateTibberPrices` minimal**

The GraphQL request asks for home `id`, `appNickname`, and `currentSubscription.priceInfo.today/tomorrow { total startsAt }`. Deduplicate by `startMs`; identical duplicate prices are accepted once, contradictory duplicates are errors. Sort cheapest intervals by price then start time for deterministic selection.

- [ ] **Step 4: Führe Task-2- und Gesamttests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --test tests/price.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
```

Expected: all tests PASS with zero warnings/failures.

- [ ] **Step 5: Committe Task 2**

```bash
git add src/cerbo-test/price.mjs tests/price.test.mjs
git -c user.name=Codex -c user.email=codex@local commit -m "feat: normalize Tibber price windows"
```

### Task 3: Fail-closed Lade-Testcontroller

**Entwicklungsprompt:**

> Implementiere den reinen ereignisgesteuerten Controller aus der freigegebenen Spec. Jede Hardwareaktion ist nur ein zurückgegebenes Action-Objekt; der Controller greift nie selbst auf Dateien, Zeit, Netzwerk oder Victron zu. Beweise per Tests Persist-before-write, Limits, Restore, Restart-Recovery und Konflikterkennung.

**Files:**
- Create: `src/cerbo-test/controller.mjs`
- Create: `tests/controller.test.mjs`

**Interfaces:**
- Consumes: normalized config and journal helpers from Task 1; `PriceEvaluation` from Task 2.
- Produces: `createInitialState() -> ControllerState` with mode `DISARMED`.
- Produces: `transition(state: ControllerState, event: ControllerEvent, context: ControllerContext) -> { state: ControllerState, actions: ControllerAction[], status: object }`.
- Modes: `DISARMED`, `ARMED`, `PREPARING`, `CHARGING_TEST`, `RESTORING`, `FAULT`.
- Events: `BOOT`, `ARM`, `TICK`, `JOURNAL_SAVED`, `MIN_SOC_OBSERVED`, `DISARM`, `IO_ERROR`.
- Context: `{config, telemetry:{soc:{value,observedAtMs}, minSoc:{value,observedAtMs}}, price, journal:{ready, latestRecord, latestSlot}}`.
- Actions: `PERSIST_RECORD`, `WRITE_MIN_SOC`, `LOG`; `WRITE_MIN_SOC` contains only finite integer `value` in `0..100` and reason `test_target` or `restore_baseline`.

- [ ] **Step 1: Schreibe fehlschlagende Controller-Tests**

Required named tests and central assertions:

```js
test('default arm fails closed without live authorization', () => {
  const result = transition(initial, armEvent, passiveContext);
  assert.equal(result.state.mode, 'DISARMED');
  assert.equal(result.actions.some(a => a.type === 'WRITE_MIN_SOC'), false);
});

test('persists restore-pending session before first hardware write', () => {
  const prepared = transition(armed, cheapTick, liveContext);
  assert.deepEqual(prepared.actions.map(a => a.type), ['PERSIST_RECORD']);
  const afterSave = transition(prepared.state, journalSaved, liveContext);
  assert.equal(afterSave.actions[0].type, 'WRITE_MIN_SOC');
});

test('fractional soc never requests more than five additional points', () => {
  assert.equal(startTestAtSoc(55.7).writeValue, 60);
});

test('boot recovery may restore a valid pending baseline while live flag is false', () => {
  const result = transition(initial, bootWithPending, passiveContext);
  assert.deepEqual(result.actions[0], {type:'WRITE_MIN_SOC', value:20, reason:'restore_baseline'});
});
```

Also cover: arm waits without writing until `cheapNow`; max-price and freshness blocks; target/baseline bounds; target already met; 12-hour arm expiry; 15-minute timeout; price ceases to be cheap; SoC becomes stale; manual disarm; journal-save error; restore readback and completed record; maximum three restore retries; both-journal-invalid fault; forward clock jump; backward clock jump; external value equal baseline completes; external value different from target/baseline faults with no further write; no action type can represent BatteryLife state or power setpoint.

- [ ] **Step 2: Führe Controller-Tests aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/controller.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/cerbo-test/controller.mjs`.

- [ ] **Step 3: Implementiere den minimalen Zustandsautomaten**

Pass `nowMs` only through events; never call `Date.now()` in pure controller code. A pending session is written before `test_target`. Restore has priority over all other actions. A detected foreign minimum-SoC value faults without overwriting it.

- [ ] **Step 4: Führe Task-3- und Gesamttests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --test tests/controller.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
```

Expected: all tests PASS; zero failures and warnings.

- [ ] **Step 5: Committe Task 3**

```bash
git add src/cerbo-test/controller.mjs tests/controller.test.mjs
git -c user.name=Codex -c user.email=codex@local commit -m "feat: add fail-closed Cerbo test controller"
```

### Task 4: Deterministischer Node-RED-Flowgenerator

**Entwicklungsprompt:**

> Erzeuge aus den getesteten Modulen einen deterministischen, direkt importierbaren Node-RED-Flow. Verwende nur Core- und Victron-Nodes, exakt einen MinimumSocLimit-Writer ohne Initialwert und sichere Adapter für HTTP, Journal und Controlleractions. Beginne mit Strukturtests und ändere den alten Flow nicht.

**Files:**
- Create: `scripts/build-cerbo-test-flow.mjs`
- Create: `tests/flow-structure.test.mjs`
- Create/Generate: `flows-cerbo-test.json`
- Test-only read: `flows.json`

**Interfaces:**
- Consumes: all Task-1–3 modules.
- Produces: `buildFlow() -> NodeRedNode[]` and `serializeFlow(nodes) -> string` exported from the build script.
- Produces: CLI behavior `node scripts/build-cerbo-test-flow.mjs` writing deterministic UTF-8 JSON plus one newline to `flows-cerbo-test.json`.
- Embedding contract: concatenate module sources in dependency order, remove only top-level ESM `import`/`export` syntax, and append thin Node-RED adapters. Generated function bodies contain no unresolved module syntax.
- Fixed logical node IDs must include tab, local-config, Tibber poll/request/evaluator, SoC input, minimum-SoC input, boot/arm/disarm injects, controller, journal reader/writer/readback, action router, write guard, exactly one ESS output, debug, catch and status handling.

- [ ] **Step 1: Schreibe fehlschlagende Flow-Strukturtests**

Required assertions:

```js
test('generated flow has exactly one allowed hardware writer', () => {
  const writers = flow.filter(n => n.type.startsWith('victron-output'));
  assert.equal(writers.length, 1);
  assert.equal(writers[0].type, 'victron-output-ess');
  assert.equal(writers[0].path, '/Settings/CGwacs/BatteryLife/MinimumSocLimit');
  assert.equal(Object.hasOwn(writers[0], 'initial'), false);
});

test('repository defaults cannot authorize a live write', () => {
  assert.match(localConfig.func, /allowLiveWrites:\s*false/);
  assert.match(localConfig.func, /maxPriceEurPerKwh:\s*null/);
});

test('legacy flow remains byte-identical', () => {
  assert.equal(sha256(flowsJson), '90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db');
});
```

Also assert JSON validity, unique IDs, valid wire targets, allowed node-type allowlist, no BatteryLife-state or grid-setpoint path, no secrets/Authorization value, no output initial value, all output predecessors pass through stable controller/journal/write-guard IDs, startup injects cannot bypass the guard, embedded code has no `import`/`export`, GraphQL/HTTP errors are sanitized, and two consecutive builds are byteidentical.

- [ ] **Step 2: Führe Strukturtests aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/flow-structure.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `scripts/build-cerbo-test-flow.mjs` or missing `flows-cerbo-test.json`.

- [ ] **Step 3: Implementiere Generator, Node-RED-Adapter und Flowgraph minimal**

The local-config function contains only empty `tibberToken`, empty optional home ID, `maxPriceEurPerKwh:null`, passive defaults and comments telling the user to edit locally. HTTP request construction must never forward headers into Debug. The file adapter alternates `-a.json`/`-b.json`, writes overwrite-only, reads back before emitting `JOURNAL_SAVED`, and routes errors to `IO_ERROR`. The write guard accepts only controller actions `test_target` or `restore_baseline` with finite integer payloads.

- [ ] **Step 4: Generiere den Flow und führe alle Tests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node scripts/build-cerbo-test-flow.mjs
/tmp/codex-node-v22.14.0/bin/node --test tests/flow-structure.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
jq empty flows-cerbo-test.json
sha256sum flows.json
```

Expected: generated file exists; all tests PASS; `jq` exits 0; legacy hash matches the global constraint.

- [ ] **Step 5: Committe Task 4**

```bash
git add scripts/build-cerbo-test-flow.mjs tests/flow-structure.test.mjs flows-cerbo-test.json
git -c user.name=Codex -c user.email=codex@local commit -m "feat: generate safe Cerbo Node-RED test flow"
```

### Task 5: Cerbo-Testanleitung und End-to-End-Verifikation

**Entwicklungsprompt:**

> Dokumentiere den echten Cerbo-Test als vorsichtige, deutsche Schrittfolge: Backup, Import, Service-Auswahl, Dry-Run, lokale Secrets, manuelles Arm, Beobachtung, Restore und manueller Notfallweg. Behaupte keinen Hardwaretest. Ergänze dokumentprüfende Tests und führe anschließend alle Build-, Sicherheits- und Reproduzierbarkeitsprüfungen aus.

**Files:**
- Create: `CERBO_TEST.md`
- Create: `tests/docs.test.mjs`
- Modify: `README.md`
- Verify: all created files plus unchanged `flows.json`

**Interfaces:**
- Consumes: exact node names, defaults, status reasons and generated filename from Task 4.
- Produces: German runbook with sections Voraussetzungen, Backup, Import auf `https://<GX-IP>:1881/`, Victron-Service-Auswahl, Dry-Run, lokale Tibber-Konfiguration, Live-Test, erwartete Beobachtungen, automatischer Restore, `DISARM / RESTORE`, manueller Rückweg and Grenzen.
- Produces: README link to `CERBO_TEST.md` and explicit statement that no hardware test has yet been performed.

- [ ] **Step 1: Schreibe fehlschlagende Dokumenttests**

Create tests asserting that `CERBO_TEST.md` exists and contains all required sections, `ALLOW_LIVE_WRITES=false`, the 5-point/15-minute hard limits, journal recovery, exclusive MinimumSocLimit control, backup and manual restore instructions, and no real-looking Tibber token. Assert README links both `flows-cerbo-test.json` and `CERBO_TEST.md` and retains the warning that no installation test was performed.

- [ ] **Step 2: Führe Dokumenttests aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/docs.test.mjs`

Expected: FAIL because `CERBO_TEST.md` does not exist and README lacks the links.

- [ ] **Step 3: Schreibe Runbook und README-Ergänzung minimal**

Link the official Victron Venus OS Large manual and state that Deploy starts flows. Tell the user to record the normal minimum SoC before arming, ensure no other controller writes it, monitor actual charge behavior, and use Cerbo UI manual restoration if readback fails. Explain that the flow deliberately does not change ESS state or force grid charging.

- [ ] **Step 4: Führe vollständige Verifikation aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --test
/tmp/codex-node-v22.14.0/bin/node scripts/build-cerbo-test-flow.mjs
cp flows-cerbo-test.json /tmp/flows-cerbo-test.first.json
/tmp/codex-node-v22.14.0/bin/node scripts/build-cerbo-test-flow.mjs
cmp /tmp/flows-cerbo-test.first.json flows-cerbo-test.json
jq empty flows-cerbo-test.json
test "$(sha256sum flows.json | cut -d' ' -f1)" = "90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db"
git diff --check
```

Expected: all tests PASS; reproducibility `cmp` exits 0; JSON parse exits 0; legacy hash matches; diff check prints nothing.

- [ ] **Step 5: Committe Task 5**

```bash
git add CERBO_TEST.md README.md tests/docs.test.mjs flows-cerbo-test.json
git -c user.name=Codex -c user.email=codex@local commit -m "docs: add Cerbo GX test runbook"
```

- [ ] **Step 6: Whole-branch review and final evidence**

Dispatch a fresh reviewer against the design and this plan. Address findings through the original task implementer when scoped, rerun the full verification block, and report explicitly that software checks passed but the physical Cerbo test remains for the user to perform.
