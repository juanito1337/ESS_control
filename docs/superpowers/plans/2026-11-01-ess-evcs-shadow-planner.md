# Cerbo ESS/EVCS Shadow Planner Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Einen importierbaren, vollständig schreibfreien Cerbo-Flow bauen, der ESS- und EVCS-Telemetrie beobachtet, bis zur nächsten Werktagsdeadline um 07:00 Uhr einen konservativen 10-kWh-Ladeplan aus den billigsten Tibber-Intervallen bis maximal 0,30 EUR/kWh berechnet und Status sowie Zukunftsplan ausschließlich an Home Assistant veröffentlicht.

**Architecture:** Kleine, reine ECMAScript-Module normalisieren Konfiguration, Zeitraster, Tibber-Preise und Cerbo-Telemetrie, führen die periodenübergreifende EV-Energiebilanz und erzeugen einen deterministischen Shadow-Plan. Ein Generator bettet die geprüften Module in ein separates Node-RED-Artefakt ein; dieses besitzt nur Victron-Eingänge, einen Tibber-HTTP-Eingang, lokale Session-Persistenz und MQTT-Ausgänge. Ohne validierte PV-/Lastprognose plant diese erste, eigenständig testbare Stufe ausschließlich `EV_GRID_CHEAP` und `ESS_NORMAL`; Prognosemodell und Hardware-Executor folgen in getrennten Plänen.

**Tech Stack:** Node.js 22.14.0 ohne npm-Abhängigkeiten, `node:test`, ECMAScript modules, Node-RED Core nodes, offizielle Victron-Palette aus Venus OS Large, Tibber GraphQL, MQTT und Home-Assistant-MQTT-Discovery.

**Spec:** `docs/superpowers/specs/2026-11-01-ess-evcs-control-design.md`

## Global Constraints

- `flows.json` bleibt byteidentisch mit SHA-256 `90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db`.
- `flows-cerbo-test.json` bleibt byteidentisch mit SHA-256 `d8e5b64aa7006feaca83ba89cf2e19fb9de8c943ffceb344d51b8d8f4911505f`; weder Generator noch Module des bereits gebauten Minimum-SoC-Testflows werden geändert.
- Das neue Importartefakt heißt exakt `flows-ess-shadow.json` und liegt in einem eigenen Node-RED-Tab.
- Der Shadow-Flow enthält null `victron-output-*`, null `mqtt in`, null Command-Topics, null Output-Initialwerte und keine sonstige Hardwareausgabe.
- Zulässige Cerbo-Laufzeitabhängigkeiten sind ausschließlich Node-RED-Core-Nodes und die offizielle, mit Venus OS Large gelieferte Victron-Palette.
- Der Tibber-Token wird ausschließlich als lokale Credential des Node-RED-HTTP-Request-Nodes gespeichert. Function-Code, Repository, generiertes JSON, Debug und MQTT enthalten weder Token noch Authorization-Header, Home-ID, Seriennummer oder EVCS-Service-ID.
- MQTT-Zugangsdaten werden ausschließlich im lokalen `mqtt-broker`-Credential-Node gespeichert. Der Cerbo-Benutzer ist brokerseitig publish-only; Home Assistant und Monitoring sind subscribe-only.
- Das Anschließen des Fahrzeugs löst keine Aktion aus. Diese Stufe berechnet und veröffentlicht nur einen Plan.
- Pro lokaler Mobilitätsperiode werden genau `10 kWh` bis zur nächsten Werktagsdeadline `07:00 Europe/Berlin` angestrebt; erneutes Anstecken vor derselben Deadline erzeugt kein neues Ziel.
- Für geplanten Netzstrom gilt hart `price <= 0.30 EUR/kWh`; es gibt keinen teuren automatischen Fallback.
- EV-Strom wird ganzzahlig zwischen `6 A` und `min(16 A, EVCS-Maximalstrom, Anlagenlimit)` geplant. Bei drei Phasen sind `3 x 6 A`, also etwa `4.14 kW`, das Minimum.
- Fehlende Gesamt- oder Phasenlimits und -reserven des Hausanschlusses, unvollständige Preisabdeckung, veraltete Pflichttelemetrie oder inkonsistente Session-Energie ergeben `PLAN_INVALID`, niemals geschätzte Freigaben.
- In dieser Stufe sind alle EV-Energiequellen `GRID_CHEAP`, alle ESS-Aktionen `ESS_NORMAL`, geplante PV-/Batterieenergie ist `0 kWh` und geplanter Batterieexport ist immer `0 kWh`. Eine unbekannte Prognose wird als `forecast_quality: "unavailable"` veröffentlicht, nicht als Nullprognose ausgegeben.
- Dynamic ESS darf während dieses rein passiven Shadow-Tests aktiv bleiben. Vor einem späteren Executor wird es gemäß Spec ausgeschaltet.
- Discovery-Nachrichten sind retained; Status und Plan sind nicht retained und werden zusätzlich periodisch veröffentlicht. Wegen des Verbots von `mqtt in` wird kein Home-Assistant-Birth-Topic abonniert.
- Build und Tests haben keine npm-Abhängigkeiten. Falls kein System-Node vorhanden ist, wird ausschließlich das bereits geprüfte offizielle Archiv unter `/tmp/codex-node-v22.14.0` verwendet; es erfolgt keine Systeminstallation.
- Jeder Task folgt Red-Green-Refactor, endet mit vollständigem Testlauf und eigenem Commit und erhält vor dem nächsten Task einen Spec- und Code-Review.

## Review Focus

1. **DST oder Preisreihe endet vor der 07:00-Deadline:** Weder ein 23-/25-Stunden-Tag noch ein fehlendes `tomorrow` darf Slots verschieben oder eine lückenhafte Reihe gültig machen. Task 2 pinnt dies mit Deadline-, DST-, Gap- und Coverage-Tests.
2. **Replug oder Neustart bei zurückgesetzter `/Session/Energy`:** Bereits geladene Energie derselben Mobilitätsperiode darf nicht verloren gehen oder ein zweites 10-kWh-Ziel auslösen. Task 3 testet Disconnect/Reconnect, Restart und unerklärte Regression getrennt.
3. **Gesamt- oder Einphasen-Headroom liegt unter 6 A oder reicht nur für einen Teil des Ziels:** Der Planner verwendet das strengste Gesamt-/Phasenlimit, plant weder Unterstrom noch Grenzüberschreitung und meldet exakt `PLAN_INFEASIBLE` beziehungsweise `PLAN_PARTIAL`. Task 4 deckt beide Fälle ab.
4. **Geheimnis oder Schreibpfad gelangt durch Generator-/MQTT-Regression ins Artefakt:** Tokenähnliche Werte, `Authorization`, Service-IDs, Hardwareausgänge, MQTT-Eingänge und Command-Topics müssen den Build brechen. Tasks 5 und 6 enthalten rekursive Payload- und Flow-Strukturtests.
5. **Home Assistant startet neu, während `plan_id` unverändert ist:** Ohne Birth-Subscription muss spätestens nach 60 Sekunden wieder ein Status- und Plan-Paket eintreffen; Discovery bleibt retained. Tasks 5 und 6 testen Flags und periodischen Publish-Pfad.

---

## Scope Boundary

Dieser Plan implementiert Stufe 1 und eine konservative, eigenständig nutzbare erste Scheibe von Stufe 2 der Spec. Er liefert reale Beobachtung, Session-Bilanz, Preisplanung, Zukunftszyklen und Home-Assistant-Anzeige, aber noch keine PV-/Verbrauchsprognose und keine Hardwaresteuerung.

Die lokalen Gesamt- und Phasenreserven sind in dieser Stufe konservative Planannahmen, kein Nachweis für eine spätere Ausführung. Ein Executor darf sie erst verwenden, nachdem reale Netz-/Phasentelemetrie und die Lastprognose im Folgeplan ergänzt und validiert wurden.

Nach drei bis sieben Tagen Shadow-Daten entstehen getrennte Folgepläne für:

1. den forecast-gestützten gemeinsamen ESS-/EV-Trajektorienplaner,
2. den kurz beaufsichtigten 6-A-EVCS-Livetest mit unabhängigem Timeout,
3. den journalisierten ESS-/EVCS-Executor,
4. die Produktivautomatik nach nachgewiesenem stationseitigem Abschaltweg.

## File Map

| Datei | Verantwortung |
| --- | --- |
| `src/ess-shadow/config.mjs` | Feste Produktregeln und lokale, nicht geheime Anlagenkonfiguration validieren |
| `src/ess-shadow/telemetry.mjs` | ESS-/EVCS-Samples typisieren, altern und in erlaubte Zustände normalisieren |
| `src/ess-shadow/time-grid.mjs` | Lokale Werktagsdeadline und stabile Mobilitätsperioden über DST berechnen |
| `src/ess-shadow/tariff.mjs` | Tibber-GraphQL-Payload auf lückenlose 15-/60-Minuten-Intervalle normalisieren |
| `src/ess-shadow/session-ledger.mjs` | Geladene Energie pro Mobilitätsperiode und Zwei-Slot-Persistenz führen |
| `src/ess-shadow/planner.mjs` | Deterministischen, preisoptimierten und output-freien EV-/ESS-Shadow-Plan erzeugen |
| `src/ess-shadow/mqtt-payload.mjs` | Bereinigte Status-, Plan-, Event- und HA-Discovery-Payloads erstellen |
| `scripts/build-ess-shadow-flow.mjs` | Getestete Module in `flows-ess-shadow.json` einbetten |
| `tests/ess-shadow-*.test.mjs` | Modul-, Integrations-, Sicherheits- und Release-Regressionen |
| `ESS_SHADOW.md` | Cerbo-Import, lokale Auswahl, MQTT-ACL, HA-Prüfung und Shadow-Abnahme |
| `package.json` | Bestehende und neue Builds unter `npm run verify` zusammenführen |

## Roadmap

| Task | Entwicklungsprompt | Prüffähiges Ergebnis |
| --- | --- | --- |
| 1 | Konfiguration und Telemetrie fail-closed normalisieren | Getestete, geheimnisfreie Eingabeschicht |
| 2 | Deadline und Tibber-Zeitraster implementieren | DST-fester, vollständiger Tarifhorizont |
| 3 | Mobilitätsperiode und Session-Ledger persistieren | Kein doppeltes 10-kWh-Ziel bei Replug/Restart |
| 4 | Konservativen Preis-Planner implementieren | Erklärbarer Zukunftsplan ohne Hardwarezugriff |
| 5 | MQTT- und HA-Anzeigeprojektion implementieren | Publish-only, geheimnisfreie Anzeigeobjekte |
| 6 | Deterministischen Node-RED-Shadow-Flow generieren | Importierbares `flows-ess-shadow.json` ohne Writer |
| 7 | Build, Runbook und Release-Verifikation abschließen | Reproduzierbarer, auf dem Cerbo testbarer Meilenstein |

### Task 1: Fail-closed Konfiguration und Telemetrie

**Entwicklungsprompt:**

> Implementiere nur die reine Anlagenkonfiguration und ESS-/EVCS-Telemetrienormalisierung. Verwende keine Fremdpakete, Netzwerk-, Datei-, MQTT- oder Node-RED-APIs. Unbekannte, veraltete oder nicht endliche Pflichtwerte müssen strukturierte erlaubte Fehlercodes liefern; Fehlertexte dürfen keine Eingabewerte spiegeln.

**Files:**
- Create: `src/ess-shadow/config.mjs`
- Create: `src/ess-shadow/telemetry.mjs`
- Create: `tests/ess-shadow-config-telemetry.test.mjs`

**Interfaces:**
- Produces: `PRODUCT_RULES`, unveränderlich mit `{timezone:"Europe/Berlin", targetKwh:10, departureHour:7, departureMinute:0, departureWeekdays:[1,2,3,4,5], maxPriceEurPerKwh:0.30, minCurrentA:6, maxCurrentA:16, maxPowerKw:11, nominalVoltageV:230}`.
- Produces: `DEFAULT_LOCAL_CONFIG` mit `{evPhases:null, evPhaseIndexes:null, gridConnectionLimitKw:null, gridReserveKw:null, gridPhaseLimitA:null, gridPhaseReserveA:null, maxTelemetryAgeSeconds:30, maxPriceAgeSeconds:600, sessionFilePrefix:"/data/home/nodered/.node-red/ess-shadow-session", mqttTopicPrefix:"ess_control/cerbo"}` und ohne Credential-Felder.
- Produces: `validateShadowConfig(raw: object) -> {config: ShadowConfig, ready: boolean, errors: ErrorCode[]}`. `evPhases` ist `1|3`; `evPhaseIndexes` enthält exakt `evPhases` eindeutige Werte aus `[0,1,2]`; `gridConnectionLimitKw > 0`; `0 <= gridReserveKw < gridConnectionLimitKw`; `gridPhaseLimitA` und `gridPhaseReserveA` sind stets Arrays mit drei endlichen Werten, und für jede Phase gilt `0 <= reserve < limit`. Telemetrie-/Preisalter dürfen nur kleiner als oder gleich `30/600 s` sein, der Session-Präfix bleibt unter `/data/home/nodered/.node-red/`, der MQTT-Präfix bleibt exakt `ess_control/cerbo`, und lokale Werte dürfen keine Produktgrenze lockern.
- Produces: `EVCS_MODE`, eine feste Abbildung für `0 MANUAL`, `1 AUTO`, `2 SCHEDULE`.
- Produces: `EVCS_STATUS`, exakt nach der live installierten Cerbo-Palette: `0 DISCONNECTED`, `1 CONNECTED`, `2 CHARGING`, `3 CHARGED`, `4 WAITING_FOR_SUN`, `5 WAITING_FOR_RFID`, `6 WAITING_FOR_START`, `7 LOW_SOC`, `8 GROUND_TEST_ERROR`, `9 WELDED_CONTACTS_ERROR`, `10 CP_INPUT_SHORT`, `11 RESIDUAL_CURRENT`, `12 UNDERVOLTAGE`, `13 OVERVOLTAGE`, `14 OVERHEATING`, `15..19 RESERVED`, `20 CHARGING_LIMIT`, `21 START_CHARGING`, `22 SWITCHING_TO_3_PHASE`, `23 SWITCHING_TO_1_PHASE`, `24 STOP_CHARGING`.
- Status `8..14`, `15..19` und jede Ganzzahl außerhalb `0..24` sind fail-closed ungültig. `5`, `7` und `21..24` werden als nicht planbarer `BLOCKED_OR_TRANSITIONAL`-Zustand veröffentlicht. Nur `1`, `2`, `4`, `6` und `20` sind für eine Shadow-Planung zulässig; `0` ist abwesend und `3` ist voll.
- Produces: `normalizeTelemetry(samples: SampleMap, nowMs: number, config: ShadowConfig) -> TelemetrySnapshot`.
- `SampleMap` enthält `{soc,minSoc,evStatus,evMode,evSetCurrent,evMaxCurrent,evCurrent,evPower,evL1Power,evL2Power,evL3Power,evSessionEnergy,evSessionTime}`; jedes Sample hat `{value, observedAtMs}`.
- `TelemetrySnapshot` enthält ausschließlich `{ok,errors,observedAtMs,maxAgeMs,system:{soc,minSoc},evcs:{state,connected,charging,mode,setCurrentA,maxCurrentA,currentA,powerKw,phasePowerKw,sessionEnergyKwh,sessionTimeSeconds}}`; `observedAtMs` ist der älteste Zeitstempel aller Pflichtsamples und `maxAgeMs = nowMs - observedAtMs`.

- [ ] **Step 1: Prüfe die vorhandene Node-22-Testlaufzeit**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --version
```

Expected: `v22.14.0`. Falls die Datei fehlt, führe exakt die Download-, SHA-256- und Extraktionsschritte aus `docs/superpowers/plans/2026-10-31-cerbo-test-flow.md` aus; keine Systeminstallation.

- [ ] **Step 2: Schreibe die fehlschlagenden Konfigurations- und Telemetrietests**

Create named tests with these central assertions:

```js
test('default local configuration is incomplete but never contains credentials', () => {
  const result = validateShadowConfig({});
  assert.equal(result.ready, false);
  assert.deepEqual(result.errors, ['EV_PHASES_REQUIRED', 'EV_PHASE_INDEXES_REQUIRED',
    'GRID_LIMIT_REQUIRED', 'GRID_RESERVE_REQUIRED',
    'GRID_PHASE_LIMIT_REQUIRED', 'GRID_PHASE_RESERVE_REQUIRED']);
  assert.equal(/token|password|authorization/i.test(JSON.stringify(result.config)), false);
});

test('fresh disconnected EVCS telemetry is valid and never implies a start', () => {
  const snapshot = normalizeTelemetry(disconnectedSamples(NOW), NOW, validConfig);
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.evcs.state, 'DISCONNECTED');
  assert.equal(snapshot.evcs.connected, false);
});

test('stale or future-dated required samples fail closed', () => {
  assert.deepEqual(normalizeTelemetry(staleSamples, NOW, validConfig).errors, ['TELEMETRY_STALE']);
  assert.deepEqual(normalizeTelemetry(futureSamples, NOW, validConfig).errors, ['TELEMETRY_TIME_INVALID']);
});
```

Also cover `NaN`, infinity, negative energy/time/power, SoC outside `0..100`, current above observed EVCS maximum, unknown EV status/mode, known EV fault/limit status, duplicate/out-of-range phase indexes, one- and three-phase selections, malformed three-phase limit arrays, a reserve at or above its phase limit, an age limit above the hard maximum, a session path outside `/data`, a changed MQTT prefix, forbidden credential-shaped keys, and error arrays that never echo a supplied secret value.

- [ ] **Step 3: Führe den Task-1-Test aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-config-telemetry.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/ess-shadow/config.mjs`, not a syntax or toolchain error.

- [ ] **Step 4: Implementiere die Interfaces aus Task 1 minimal**

`validateShadowConfig` akzeptiert nur explizit erlaubte Schlüssel. `normalizeTelemetry` berechnet Alter ausschließlich aus `nowMs - observedAtMs`, verwendet keine implizite Systemzeit und gibt nur die oben definierten Felder zurück.

- [ ] **Step 5: Führe Task-1- und Gesamttests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-config-telemetry.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
```

Expected: alle Tests PASS, null Warnings und null Failures.

- [ ] **Step 6: Committe Task 1**

```bash
git add src/ess-shadow/config.mjs src/ess-shadow/telemetry.mjs tests/ess-shadow-config-telemetry.test.mjs
git -c user.name=Codex -c user.email=codex@local commit -m "feat: normalize ESS shadow telemetry"
```

### Task 2: Werktagsdeadline und Tibber-Zeitraster

**Entwicklungsprompt:**

> Implementiere die reine Zeit- und Tariflogik. Rechne lokale Deadlines explizit in `Europe/Berlin`, aber plane Preisintervalle ausschließlich über absolute Zeitstempel. Akzeptiere nur lückenlose 15- oder 60-Minuten-Folgen, genau ein Tibber-Home und einen Horizont, der die Deadline vollständig abdeckt.

**Files:**
- Create: `src/ess-shadow/time-grid.mjs`
- Create: `src/ess-shadow/tariff.mjs`
- Create: `tests/ess-shadow-time-tariff.test.mjs`

**Interfaces:**
- Consumes: `ShadowConfig` and `PRODUCT_RULES` from Task 1.
- Produces: `nextMobilityWindow(nowMs: number, timezone?: string) -> {windowId: string, windowStartMs: number, deadlineMs: number}`; `windowId` ist exakt `YYYY-MM-DD@07:00[Europe/Berlin]`. `windowStartMs` ist die unmittelbar vorherige Werktagsdeadline. Liegt `nowMs` exakt auf 07:00, beginnt die nächste Mobilitätsperiode und die Funktion liefert den nächsten Werktag um 07:00.
- Produces: `buildTibberGraphqlBody() -> {query: string}`; die Query fragt genau `viewer.homes.currentSubscription.priceInfo.today/tomorrow { total startsAt }` ab und enthält keine Credential- oder Home-ID.
- Produces: `normalizeTariff(payload: object, input: {nowMs, deadlineMs, fetchedAtMs, maxPriceAgeSeconds}) -> TariffSnapshot`.
- `TariffSnapshot` enthält `{ok,code,intervalMinutes,intervals,currentPrice,fetchedAtMs,ageMs,coverageEndMs}`; jedes Intervall ist `{startMs,endMs,totalEurPerKwh}`.
- `ok:true` verlangt genau ein Home, keine GraphQL-Fehler, endliche Preise einschließlich zulässiger negativer Preise, ausschließlich 15- oder ausschließlich 60-minütige lückenlose Intervalle, ein Intervall über `nowMs` und `coverageEndMs >= deadlineMs`.

- [ ] **Step 1: Schreibe die fehlschlagenden Deadline- und Tariftests**

Create named tests with exact expectations:

```js
test('Friday evening maps to Monday 07:00 after the autumn DST change', () => {
  const result = nextMobilityWindow(Date.parse('2026-10-30T18:00:00+01:00'));
  assert.equal(result.windowId, '2026-11-02@07:00[Europe/Berlin]');
  assert.equal(result.windowStartMs, Date.parse('2026-10-30T06:00:00Z'));
  assert.equal(result.deadlineMs, Date.parse('2026-11-02T06:00:00Z'));
});

test('exactly at a weekday deadline starts the next mobility window', () => {
  const result = nextMobilityWindow(Date.parse('2026-11-02T06:00:00Z'));
  assert.equal(result.windowId, '2026-11-03@07:00[Europe/Berlin]');
});

test('hourly and quarter-hour prices preserve absolute DST intervals', () => {
  assert.equal(normalizeTariff(hourly25HourPayload, hourlyInput).intervalMinutes, 60);
  assert.equal(normalizeTariff(quarterHour92SlotPayload, quarterInput).intervalMinutes, 15);
});

test('a gap or horizon ending before departure is invalid', () => {
  assert.equal(normalizeTariff(gappedPayload, input).code, 'PRICE_GAP');
  assert.equal(normalizeTariff(shortPayload, input).code, 'PRICE_HORIZON_INCOMPLETE');
});
```

Also cover now before 07:00, now exactly at 07:00, Friday/Saturday/Sunday, spring DST, 23-hour and 25-hour local days, a negative price, identical duplicates accepted once, conflicting duplicates, overlap, mixed 15/60 cadence, multiple homes, GraphQL errors, stale fetch, malformed timestamps, and a last interval whose inferred end exactly equals the deadline.

- [ ] **Step 2: Führe den Task-2-Test aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-time-tariff.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/ess-shadow/time-grid.mjs`.

- [ ] **Step 3: Implementiere `nextMobilityWindow`, `buildTibberGraphqlBody` und `normalizeTariff`**

Verwende `Intl.DateTimeFormat(...).formatToParts()` für lokale Kalenderteile und suche die eindeutige absolute 07:00-Instant des Zielkalendertags. Intervallenden werden aus dem nächsten Start beziehungsweise der eindeutig erkannten Kadenz abgeleitet; eine Lücke wird nie synthetisch gefüllt.

- [ ] **Step 4: Führe Task-2- und Gesamttests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-time-tariff.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
```

Expected: alle Tests PASS.

- [ ] **Step 5: Committe Task 2**

```bash
git add src/ess-shadow/time-grid.mjs src/ess-shadow/tariff.mjs tests/ess-shadow-time-tariff.test.mjs
git -c user.name=Codex -c user.email=codex@local commit -m "feat: normalize mobility deadlines and tariffs"
```

### Task 3: Mobilitätsperiode und Zwei-Slot-Session-Ledger

**Entwicklungsprompt:**

> Implementiere die reine EV-Energiebilanz und robuste Zwei-Slot-Persistenz. Ein Disconnect/Reconnect innerhalb derselben Deadline darf den bereits gelieferten Betrag nicht löschen; eine unerklärte Energieregression während fortbestehender Verbindung ist dagegen ein Fehler. Dieser Task schreibt noch keine Dateien selbst.

**Files:**
- Create: `src/ess-shadow/session-ledger.mjs`
- Create: `tests/ess-shadow-session-ledger.test.mjs`

**Interfaces:**
- Consumes: mobility window from Task 2 and normalized EVCS telemetry from Task 1.
- Produces: `createSessionRecord(observation: SessionObservation) -> {ok,code,record?}` with success code `SESSION_CREATED`.
- Produces: `advanceSessionRecord(previous: SessionRecord, observation: SessionObservation) -> {ok,code,record?,changed}` with success codes `SESSION_UNCHANGED` or `SESSION_ADVANCED`.
- `SessionObservation` ist `{windowId,windowStartMs,deadlineMs,connected,sessionEnergyKwh,sessionTimeSeconds,observedAtMs}`; bei Verbindung ist `sessionStartMs = observedAtMs - sessionTimeSeconds*1000`.
- `SessionRecord` ist `{schemaVersion:1,sequence,windowId,deadlineMs,deliveredKwh,lastSessionEnergyKwh,connected,updatedAtMs}`; alle kWh-Werte sind endlich und nicht negativ.
- Produces: `encodeSessionRecord(record) -> string`, `decodeSessionSlot(raw: string|null, slot: "a"|"b") -> SlotResult`, `selectLatestSessionSlot(a,b) -> {kind:"none"|"valid"|"invalid",record?,slot?,errors}`, and `nextSessionSlot(current: "a"|"b"|null) -> "a"|"b"`.
- Beim allerersten Start zählt `createSessionRecord` den aktuellen `/Session/Energy`-Wert nur dann als bereits geliefert, wenn das Fahrzeug verbunden ist und `sessionStartMs >= windowStartMs`. Begann eine verbundene Sitzung vor `windowStartMs` und ist ihre Energie größer als null, lautet das Ergebnis `SESSION_BASELINE_AMBIGUOUS` ohne Record. Nur der Wechsel von einer vorhandenen alten auf eine neue `windowId` startet `deliveredKwh:0` und übernimmt den aktuellen Wert als neue Baseline. Innerhalb derselben Window-ID addiert ausschließlich ein positiver Delta den gelieferten Betrag.

- [ ] **Step 1: Schreibe die fehlschlagenden Session- und Journaltests**

Create named tests with these central assertions:

```js
test('replug in the same mobility window preserves delivered energy', () => {
  const afterFour = advanceSessionRecord(initial, connectedEnergy(4)).record;
  const unplugged = advanceSessionRecord(afterFour, disconnectedEnergy(4)).record;
  const replugged = advanceSessionRecord(unplugged, connectedEnergy(0)).record;
  assert.equal(replugged.deliveredKwh, 4);
  assert.equal(replugged.lastSessionEnergyKwh, 0);
});

test('restart from either valid slot keeps the same window total', () => {
  const selected = selectLatestSessionSlot(validASequence4, validBSequence5);
  assert.equal(selected.record.sequence, 5);
  assert.equal(selected.record.deliveredKwh, 6.25);
});

test('energy regression while still connected fails closed', () => {
  const result = advanceSessionRecord(connectedAtFive, connectedEnergy(1));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SESSION_ENERGY_REGRESSION');
});

test('first boot fails closed when session energy spans the window boundary', () => {
  const result = createSessionRecord({ ...currentWindowObservation,
    connected: true, sessionEnergyKwh: 3.5, sessionTimeSeconds: 86_400 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SESSION_BASELINE_AMBIGUOUS');
  assert.equal(result.record, undefined);
});
```

Also cover a new deadline while still connected, exact sequence monotonicity, one corrupt slot plus one valid slot, two corrupt slots, equal-sequence disagreement, negative/NaN energy, timestamp rollback, exact UTF-8 roundtrip and alternating slot choice.

Add an explicit first-boot assertion: a connected observation whose session starts inside the current window with `/Session/Energy = 3.5` creates `deliveredKwh = 3.5`, while a later window rollover at the same meter value creates `deliveredKwh = 0`.

- [ ] **Step 2: Führe den Task-3-Test aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-session-ledger.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/ess-shadow/session-ledger.mjs`.

- [ ] **Step 3: Implementiere die Session- und Slot-Interfaces minimal**

Runde intern nicht auf ganze kWh; normalisiere nur `-0` zu `0`. Jede Änderung an Window-ID, Verbindungszustand, Session-Energie oder geliefertem Betrag erhöht `sequence` genau einmal und erzeugt einen persistierbaren Kandidaten.

- [ ] **Step 4: Führe Task-3- und Gesamttests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-session-ledger.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
```

Expected: alle Tests PASS.

- [ ] **Step 5: Committe Task 3**

```bash
git add src/ess-shadow/session-ledger.mjs tests/ess-shadow-session-ledger.test.mjs
git -c user.name=Codex -c user.email=codex@local commit -m "feat: persist EV mobility session energy"
```

### Task 4: Konservativer Preis-Shadow-Planner

**Entwicklungsprompt:**

> Implementiere den deterministischen Planner als reine Funktion. Wähle die billigsten zulässigen Intervalle, berechne einen ganzzahligen Ladestrom aus EVCS- und Hausanschlussgrenzen, kürze den letzten Slot exakt auf den Restbedarf und sortiere die veröffentlichte Ausführung chronologisch. Erzeuge niemals Hardwareaktionen oder eine unbewiesene PV-/Batteriezuordnung.

**Files:**
- Create: `src/ess-shadow/planner.mjs`
- Create: `tests/ess-shadow-planner.test.mjs`

**Interfaces:**
- Consumes: validated config from Task 1, `TariffSnapshot` and mobility window from Task 2, `SessionRecord` from Task 3, and `TelemetrySnapshot` from Task 1.
- Produces: `buildShadowPlan(input: {nowMs,config,window,tariff,telemetry,session}) -> ShadowPlan`.
- Produces: `computePlanId(plan: ShadowPlan) -> string`, deterministisch über exakt `{schemaVersion,status,reason,evState,observerMode,controlOwner,planningQuality,forecastQuality,windowId,deadlineMs,targetKwh,deliveredKwh,remainingKwh,plannedKwh,missingKwh,totalCostEur,nextStartMs,nextEndMs,plannedPvKwh,plannedGridKwh,plannedBatteryKwh,plannedBatteryExportKwh,essAction,cycles}`; `planId`, `createdAtMs`, `validUntilMs` und Alterswerte sind ausgeschlossen.
- `ShadowPlan` enthält `{schemaVersion:1,planId,createdAtMs,validUntilMs,status,reason,evState,observerMode:"NODE_RED_SHADOW",controlOwner:"EXTERNAL_OR_NONE",planningQuality:"PRICE_ONLY_CONSERVATIVE",forecastQuality:"unavailable",windowId,deadlineMs,targetKwh,deliveredKwh,remainingKwh,plannedKwh,missingKwh,totalCostEur,nextStartMs,nextEndMs,plannedPvKwh:0,plannedGridKwh,plannedBatteryKwh:0,plannedBatteryExportKwh:0,essAction:"ESS_NORMAL",cycles}`. Der Shadow-Flow beansprucht ausdrücklich keine exklusive Steuerung; `EXTERNAL_OR_NONE` umfasst ein parallel aktives Dynamic ESS.
- Jeder Cycle ist `{startMs,endMs,priceEurPerKwh,currentA,powerKw,energyKwh,costEur,evAction:"EV_GRID_CHEAP",energySource:"GRID_CHEAP",essAction:"ESS_NORMAL",reason:"CHEAPEST_BELOW_CAP"}`.
- Der effektive Strom ist `floor(min(16, evcs.maxCurrentA, 11000/(phases*230), (gridConnectionLimitKw-gridReserveKw)*1000/(phases*230), ...evPhaseIndexes.map(i => gridPhaseLimitA[i]-gridPhaseReserveA[i])))`; liegt er unter `6`, werden null Cycles geplant.
- Status ist `PLAN_VALID`, wenn der Rest vollständig gedeckt wird, `PLAN_PARTIAL`, wenn zulässige Slots nur einen Teil decken, `PLAN_INFEASIBLE`, wenn kein regulärer 6-A-Slot möglich ist, und `PLAN_INVALID` bei ungültigen Eingaben. Bei `EV_ABSENT` sind Ziel-/Energiefelder `null`, Cycles leer und der ESS-Status bleibt darstellbar.
- `validUntilMs` ist das Minimum aus Deadline, nächster Tarifgrenze, Ablauf der Pflichttelemetrie und Ablauf des Preis-Snapshots. `computePlanId` ignoriert `createdAtMs`, `validUntilMs` und reine Altersfelder, damit ein unveränderter Plan nicht bei jedem Tick eine neue ID erhält.
- Meldet die EVCS `CHARGED`, bevor 10 kWh in der Periode erreicht sind, lautet der Status `PLAN_INFEASIBLE` mit Reason `EV_NOT_ACCEPTING_CHARGE`; es werden keine fiktiven Cycles erzeugt. `CONNECTED`, `CHARGING`, `WAITING_FOR_START`, `WAITING_FOR_SUN` und `CHARGING_LIMIT` bleiben planbar, wobei weiterhin der beobachtete EVCS-Maximalstrom gilt. `BLOCKED_OR_TRANSITIONAL` erzeugt `PLAN_INFEASIBLE` und keine Cycles.
- Für einen teilweise laufenden Tarifslot verwendet der Planner `planningNowMs = ceil(nowMs / 60000) * 60000`; dadurch liegt kein Cycle-Start in der Vergangenheit und der Plan churnt nicht im 10-Sekunden-Takt.

- [ ] **Step 1: Schreibe die fehlschlagenden Planner-Tests**

Create named tests with exact assertions:

```js
test('chooses cheapest qualifying slots but publishes them chronologically', () => {
  const plan = buildShadowPlan(tenKwhScenarioWithUnsortedPrices);
  assert.equal(plan.status, 'PLAN_VALID');
  assert.ok(plan.cycles.every(c => c.priceEurPerKwh <= 0.30));
  assert.ok(plan.cycles.every((c, i, a) => i === 0 || a[i - 1].startMs <= c.startMs));
  assert.ok(Math.abs(plan.plannedKwh - 10) < 1e-9);
});

test('headroom below three-phase six ampere is infeasible', () => {
  const plan = buildShadowPlan({ ...baseScenario, config: configWithHeadroomKw(4.0) });
  assert.equal(plan.status, 'PLAN_INFEASIBLE');
  assert.deepEqual(plan.cycles, []);
});

test('one constrained phase caps a three-phase charging plan', () => {
  const plan = buildShadowPlan({ ...baseScenario,
    config: configWithPhaseHeadroomA([16, 5, 16]) });
  assert.equal(plan.status, 'PLAN_INFEASIBLE');
  assert.deepEqual(plan.cycles, []);
});

test('all plans keep ESS normal and assign no PV, battery or export energy', () => {
  const plan = buildShadowPlan(baseScenario);
  assert.equal(plan.essAction, 'ESS_NORMAL');
  assert.equal(plan.plannedPvKwh, 0);
  assert.equal(plan.plannedBatteryKwh, 0);
  assert.equal(plan.plannedBatteryExportKwh, 0);
});
```

Also cover price exactly `0.30`, price `0.300001`, equal-price tie by earliest start, a partially used final slot, current partially elapsed slot, 15- and 60-minute tariffs, already delivered energy, target satisfied, insufficient cheap energy, no cheap slot, stale telemetry, incomplete tariff, absent EV, wrong mobility window and deterministic `planId` across object-key order.

Also cover EVCS states `CHARGED`, `WAITING_FOR_RFID`, an electrical fault, `CHARGING_LIMIT` and a phase-switch transition below target, `validUntilMs` at each of its four possible limiting boundaries, and prove that age-only changes preserve `planId`.

- [ ] **Step 2: Führe den Task-4-Test aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-planner.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/ess-shadow/planner.mjs`.

- [ ] **Step 3: Implementiere `buildShadowPlan` und `computePlanId`**

Sortiere Kandidaten zunächst nach `(price,startMs)`, allokiere Energie, kürze nur den letzten belegten Kandidaten und sortiere die fertigen Cycles danach nach `startMs`. Verwende für den Plan-ID-Hash eine kleine deterministische, eingebettete FNV-1a-Implementierung über kanonisches JSON, damit im Node-RED-Function-Node kein Fremdmodul nötig ist.

- [ ] **Step 4: Führe Task-4- und Gesamttests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-planner.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
```

Expected: alle Tests PASS.

- [ ] **Step 5: Committe Task 4**

```bash
git add src/ess-shadow/planner.mjs tests/ess-shadow-planner.test.mjs
git -c user.name=Codex -c user.email=codex@local commit -m "feat: plan conservative EV charging windows"
```

### Task 5: Bereinigte MQTT- und Home-Assistant-Projektion

**Entwicklungsprompt:**

> Implementiere nur Anzeige-Payloads. Verwende eine Positivliste von Feldern und Fehlercodes; gib niemals rohe Eingaben, Fehlerobjekte oder Servicekennungen weiter. Home Assistant erhält ausschließlich Discovery-, Status-, Plan- und Event-Publikationen und keinerlei Command- oder Subscription-Pfad.

**Files:**
- Create: `src/ess-shadow/mqtt-payload.mjs`
- Create: `tests/ess-shadow-mqtt-payload.test.mjs`

**Interfaces:**
- Consumes: `ShadowPlan`, `TelemetrySnapshot` and `TariffSnapshot` from Tasks 1, 2 and 4.
- Produces: `buildStatusPayload(input: {nowMs:number,plan:ShadowPlan,telemetry:TelemetrySnapshot|null,tariff:TariffSnapshot|null}) -> object` with only `{schema_version,observed_at,availability,control_owner,plan_status,reason,ev_connected,ev_state,ev_mode,ev_power_kw,ev_current_a,ev_session_energy_kwh,battery_soc,min_soc,current_price_eur_per_kwh,next_start,next_end,target_kwh,missing_kwh,telemetry_age_s,price_age_s}`. Bei null/ungültigem Snapshot bleiben die zugehörigen Anzeigezahlen `null`; rohe Fehlerobjekte werden nie übernommen.
- Produces: `buildPlanPayload(plan: ShadowPlan) -> object` with the sanitized scalar plan fields and full `cycles` list from Task 4.
- Produces: `buildEventPayload(input: {code,atMs,planId?}) -> object`; `code` must come from a fixed allowlist and no arbitrary message is accepted.
- Produces: `runtimePublishPolicy() -> {statusEverySeconds:10,planEverySeconds:60,statusRetain:false,planRetain:false,eventRetain:false}`.
- Produces: `buildAvailabilityMessage(online: boolean) -> PublishMessage` on `ess_control/cerbo/availability`, QoS 1, retained, payload exactly `online` or `offline`.
- Produces: `buildDiscoveryMessages(prefix="ess_control/cerbo") -> PublishMessage[]` for binary sensor `ev_connected` and sensors `plan_status`, `ev_power`, `ev_session_energy`, `battery_soc`, `min_soc`, `current_price`, `next_start`, `next_end`, `missing_kwh`, and `future_cycles`.
- `PublishMessage` is `{topic,payload,qos:1,retain}`. Discovery uses `homeassistant/{binary_sensor|sensor}/ess_control_cerbo_<name>/config`, `retain:true`, shared availability topic `ess_control/cerbo/availability`, and contains no `command_topic`. Status-backed entities have `expire_after:30`; the plan-backed `future_cycles` entity has `expire_after:180`.
- `future_cycles` takes its state from `plan.status` and its JSON attributes from `ess_control/cerbo/plan`, so a Lovelace Markdown card can render all future cycles.

- [ ] **Step 1: Schreibe die fehlschlagenden MQTT-/Discovery-Tests**

Create named tests with these central assertions:

```js
test('discovery exposes display entities and no command surface', () => {
  const messages = buildDiscoveryMessages();
  assert.equal(messages.length, 11);
  assert.ok(messages.every(m => m.qos === 1 && m.retain === true));
  assert.equal(JSON.stringify(messages).includes('command_topic'), false);
});

test('status and plan recursively exclude secrets and service identifiers', () => {
  const json = JSON.stringify([buildStatusPayload(hostileInput), buildPlanPayload(plan)]);
  for (const forbidden of ['Bearer ', 'token-value', 'home-id', 'com.victronenergy', 'serial-number']) {
    assert.equal(json.includes(forbidden), false);
  }
});

test('status and plan are non-retained and eligible for sixty-second republish', () => {
  assert.deepEqual(runtimePublishPolicy(), {statusEverySeconds:10, planEverySeconds:60,
    statusRetain:false, planRetain:false, eventRetain:false});
});

test('availability is retained and display entities expire after missed publishes', () => {
  assert.deepEqual(buildAvailabilityMessage(true), {
    topic: 'ess_control/cerbo/availability', payload: 'online', qos: 1, retain: true });
  const configs = buildDiscoveryMessages().map(message => message.payload);
  assert.ok(configs.every(config => [30, 180].includes(config.expire_after)));
});
```

Also cover null values for absent EV, ISO timestamps, numeric rounding only at the presentation boundary, unknown event code rejection, maximum cycle count `<= 144`, exact topic allowlist, online/offline availability, and no topic containing `command`, `/set`, `/start` or `/stop`.

- [ ] **Step 2: Führe den Task-5-Test aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-mqtt-payload.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/ess-shadow/mqtt-payload.mjs`.

- [ ] **Step 3: Implementiere die Payload-, Discovery- und Policy-Funktionen**

Serialisiere noch nicht im Modul; liefere plain objects beziehungsweise `PublishMessage.payload` als plain object. Der spätere Flow-Adapter ist allein für `JSON.stringify` zuständig und verwirft jede nicht allowlistete Topic-Zuordnung.

- [ ] **Step 4: Führe Task-5- und Gesamttests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-mqtt-payload.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
```

Expected: alle Tests PASS.

- [ ] **Step 5: Committe Task 5**

```bash
git add src/ess-shadow/mqtt-payload.mjs tests/ess-shadow-mqtt-payload.test.mjs
git -c user.name=Codex -c user.email=codex@local commit -m "feat: project ESS shadow state to MQTT"
```

### Task 6: Deterministischer Node-RED-Shadow-Flow

**Entwicklungsprompt:**

> Erzeuge ein separates, importierbares Node-RED-Artefakt aus den geprüften Modulen. Alle Victron-Servicefelder, Tibber-Credentials und MQTT-Credentials bleiben leer. Implementiere exakte Zwei-Slot-Readbacks für das Session-Ledger, korrelierte HTTP-Antworten, periodische Planung/Publikation und vollständig bereinigte Debug-Ausgabe. Füge unter keinen Umständen einen Victron-Output oder MQTT-Input hinzu.

**Files:**
- Create: `scripts/build-ess-shadow-flow.mjs`
- Create: `tests/ess-shadow-flow-structure.test.mjs`
- Create: `tests/legacy-artifacts.test.mjs`
- Generate: `flows-ess-shadow.json`

**Interfaces:**
- Consumes: every module from Tasks 1-5.
- Produces: `buildEssShadowFlow() -> NodeRedNode[]` and `serializeEssShadowFlow(nodes) -> string`.
- Produces: exactly one tab labelled `Cerbo ESS + EV shadow (READ ONLY)`.
- Required input nodes: `victron-input-system` at `/Dc/Battery/Soc`; `victron-input-ess` at `/Settings/CGwacs/BatteryLife/MinimumSocLimit`; and `victron-input-evcharger` at `/Status`, `/Mode`, `/SetCurrent`, `/MaxCurrent`, `/Current`, `/Ac/Power`, `/Ac/L1/Power`, `/Ac/L2/Power`, `/Ac/L3/Power`, `/Session/Energy`, `/Session/Time`.
- The Tibber `http request` node has fixed HTTPS URL `https://api.tibber.com/v1-beta/gql`, `authType:"bearer"`, no Function-generated `Authorization` header and no exported credential value.
- The MQTT config node has blank broker host and blank credentials in the artifact, port `1883`, QoS 1, LWT topic `ess_control/cerbo/availability`, payload `offline`, retained.
- Boot reads both ledger slots, validates the newest, writes each changed record to the inactive slot, closes the file and reads back byte-for-byte before accepting it in runtime state.
- Injects: boot once after `0.5 s`, Tibber poll every `300 s`, telemetry/status tick every `10 s`, plan republish every `60 s`, discovery publish once after boot.
- Boot publishes `online` retained with QoS 1 to `ess_control/cerbo/availability`; broker disconnect uses the configured retained `offline` LWT.
- Jede gültige Änderung an Tarif, Telemetrie, Session-Ledger oder Mobilitätsfenster berechnet neu; ein geänderter `planId` wird sofort und zusätzlich spätestens alle 60 Sekunden veröffentlicht.
- MQTT outputs accept only the exact publish topics produced by Task 5; there is no wire path from MQTT to planning.

- [ ] **Step 1: Schreibe die fehlschlagenden Flow-Struktur- und Freeze-Tests**

Create named tests with these central assertions:

```js
test('shadow flow has no hardware writer, mqtt input or command topic', () => {
  assert.equal(flow.filter(n => n.type.startsWith('victron-output-')).length, 0);
  assert.equal(flow.filter(n => n.type === 'mqtt in').length, 0);
  assert.equal(flow.some(n => /command|\/set|\/start|\/stop/i.test(n.topic ?? '')), false);
});

test('all real services and credentials are blank in the generated artifact', () => {
  assert.ok(flow.filter(n => n.type.startsWith('victron-input-')).every(n => n.service === ''));
  const bytes = serializeEssShadowFlow(buildEssShadowFlow());
  assert.equal(/Bearer |Authorization|com\.victronenergy|serialNumber|deviceSerial/i.test(bytes), false);
});

test('existing artifacts remain byte-identical', () => {
  assert.equal(sha256('flows.json'), '90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db');
  assert.equal(sha256('flows-cerbo-test.json'), 'd8e5b64aa7006feaca83ba89cf2e19fb9de8c943ffceb344d51b8d8f4911505f');
});
```

Also cover unique/stable node IDs, valid wires, Core/Victron-only type allowlist, exact input paths, blank broker, bearer auth without token, LWT flags, non-retained status/plan outputs, retained discovery/availability outputs, 10-/60-/300-second injects, function compilation in `vm` and deterministic serialization. Forbidden writers, inputs, credentials and headers are asserted against the generated shipping artifact rather than source-text greps.

Add VM adapter tests proving:

- no plan or MQTT status is emitted before both ledger boot reads finish;
- one corrupt ledger slot plus one valid slot selects the valid record;
- two corrupt slots publish only sanitized `PLAN_INVALID` with `SESSION_LEDGER_INVALID`;
- a changed record becomes current only after byte-exact inactive-slot readback;
- a late Tibber response with the wrong request/generation ID is discarded;
- hostile HTTP bodies, Catch errors and status text never reach Debug or MQTT.

- [ ] **Step 2: Führe den Task-6-Test aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-flow-structure.test.mjs tests/legacy-artifacts.test.mjs`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `scripts/build-ess-shadow-flow.mjs`.

- [ ] **Step 3: Implementiere Generator und Node-RED-Adapter minimal**

Nutze das vorhandene Embed-/Serializer-Muster aus `scripts/build-cerbo-test-flow.mjs`, ohne diese Datei zu ändern. Jeder Adapter baut aus eingehenden Envelopes ein neues allowlistetes Objekt; Catch/Status-Nachrichten werden zu festen Fehlercodes reduziert und rohe `msg`-Objekte erreichen weder Debug noch MQTT.

- [ ] **Step 4: Generiere das Artefakt und führe Task-6- sowie Gesamttests aus**

Run:

```bash
/tmp/codex-node-v22.14.0/bin/node scripts/build-ess-shadow-flow.mjs
/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-flow-structure.test.mjs tests/legacy-artifacts.test.mjs
/tmp/codex-node-v22.14.0/bin/node --test
```

Expected: `flows-ess-shadow.json` wird deterministisch erzeugt; alle Tests PASS.

- [ ] **Step 5: Committe Task 6**

```bash
git add scripts/build-ess-shadow-flow.mjs tests/ess-shadow-flow-structure.test.mjs tests/legacy-artifacts.test.mjs flows-ess-shadow.json
git -c user.name=Codex -c user.email=codex@local commit -m "feat: generate passive Cerbo ESS shadow flow"
```

### Task 7: Release-Build, Cerbo-Runbook und Shadow-Abnahme

**Entwicklungsprompt:**

> Integriere beide Flow-Generatoren in den reproduzierbaren Build und schreibe ein schrittweises Cerbo-Runbook. Das Runbook muss Geheimnisrotation, abgesicherten Node-RED-Adminzugang, Serviceauswahl, lokale Anlagenwerte, MQTT-ACLs, Home-Assistant-Anzeige, Abbruch und eine drei- bis siebentägige Shadow-Abnahme beschreiben. Es darf keinen Hardwaretest oder Executor aktivieren.

**Files:**
- Modify: `package.json`
- Create: `ESS_SHADOW.md`
- Create: `tests/ess-shadow-release.test.mjs`
- Track: `docs/superpowers/specs/2026-11-01-ess-evcs-control-design.md`
- Track: `docs/superpowers/plans/2026-11-01-ess-evcs-shadow-planner.md`

**Interfaces:**
- `package.json` exposes `build:cerbo-test`, `build:ess-shadow`, `build`, `test`, and `verify`; `build` runs both generators and `verify` runs build followed by all tests.
- `ESS_SHADOW.md` is the operator contract for importing only `flows-ess-shadow.json`, selecting every blank Victron service, entering non-secret site values, configuring the Tibber HTTP credential and MQTT broker credential locally, deploying and checking `PLAN_*` states.
- The runbook states explicitly: Dynamic ESS may remain enabled during shadow mode; no EVCS/ESS setting is changed; Home Assistant is display-only; a disabled tab stops observation only; `flows-cerbo-test.json` is a separate test and is not imported as a replacement.
- The runbook includes a concrete read-only Lovelace Markdown-card example that renders the `cycles` attribute of `sensor.ess_control_future_cycles` as a table with start, end, price, current and planned kWh.
- Before deployment, the runbook requires rotation of the previously used Tibber token and an authenticated, non-public Node-RED admin endpoint; no credential may be pasted into a Function node.

- [ ] **Step 1: Schreibe den fehlschlagenden Release-Vertragstest**

Create named tests with these central assertions:

```js
test('release build includes both independent flow generators', () => {
  assert.match(pkg.scripts.build, /build:cerbo-test/);
  assert.match(pkg.scripts.build, /build:ess-shadow/);
  assert.match(pkg.scripts.verify, /build/);
  assert.match(pkg.scripts.verify, /test/);
});

test('release build regenerates the deterministic shadow artifact', () => {
  const npm = resolve(dirname(process.execPath), 'npm');
  const result = spawnSync(npm, ['run', 'build', '--silent'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync('flows-ess-shadow.json', 'utf8'),
    serializeEssShadowFlow(buildEssShadowFlow()));
});
```

The task reviewer, not a brittle prose-grep test, verifies that the runbook names all 13 Victron input selections; the six required local values `EV_PHASES`, `EV_PHASE_INDEXES`, `GRID_CONNECTION_LIMIT_KW`, `GRID_RESERVE_KW`, `GRID_PHASE_LIMIT_A`, `GRID_PHASE_RESERVE_A`; Tibber bearer credential; MQTT publish-only ACL; future-cycle table; secret rotation; secured Node-RED admin access; backup/export; exact import artifact; and zero instructions to enable a writer.

- [ ] **Step 2: Führe den Release-Test aus und bestätige RED**

Run: `/tmp/codex-node-v22.14.0/bin/node --test tests/ess-shadow-release.test.mjs`

Expected: FAIL because the new package build scripts do not yet include `build:ess-shadow`.

- [ ] **Step 3: Aktualisiere `package.json` und schreibe `ESS_SHADOW.md`**

Use exactly these script relationships:

```json
{
  "test": "node --test",
  "build:cerbo-test": "node scripts/build-cerbo-test-flow.mjs",
  "build:ess-shadow": "node scripts/build-ess-shadow-flow.mjs",
  "build": "npm run build:cerbo-test && npm run build:ess-shadow",
  "verify": "npm run build && npm test"
}
```

The runbook ends with an acceptance table for: valid/current telemetry, Tibber coverage through deadline, exact 10-kWh or explained partial plan, price cap, future cycles in HA, no secret in Debug/MQTT, zero Victron outputs, and unchanged ESS/EVCS settings before/after observation.

- [ ] **Step 4: Führe den reproduzierbaren Release-Build aus**

Run:

```bash
env PATH=/tmp/codex-node-v22.14.0/bin:/usr/bin:/bin /tmp/codex-node-v22.14.0/bin/npm run verify
sha256sum flows.json flows-cerbo-test.json
git diff --check
git status --short
```

Expected:

- beide Generatoren laufen und alle Tests bestehen,
- die beiden eingefrorenen Hashes entsprechen den Global Constraints,
- `git diff --check` meldet nichts,
- nur die in diesem Plan erwarteten neuen/geänderten Dateien sind vorhanden.

- [ ] **Step 5: Führe eine abschließende Sicherheitsinspektion des erzeugten JSON aus**

Run:

```bash
rg -n 'victron-output|"type": "mqtt in"|Authorization|Bearer |command_topic|com\.victronenergy' flows-ess-shadow.json
```

Expected: keine Treffer.

- [ ] **Step 6: Committe Task 7**

```bash
git add package.json ESS_SHADOW.md tests/ess-shadow-release.test.mjs docs/superpowers/specs/2026-11-01-ess-evcs-control-design.md docs/superpowers/plans/2026-11-01-ess-evcs-shadow-planner.md
git -c user.name=Codex -c user.email=codex@local commit -m "docs: add Cerbo shadow deployment runbook"
```

## Definition of Done

- `npm run verify` erzeugt beide Flow-Artefakte deterministisch und alle Tests bestehen.
- Beide eingefrorenen Alt-Artefakte behalten ihre SHA-256-Werte.
- `flows-ess-shadow.json` lässt sich auf Venus OS Large importieren und zeigt nur noch lokal auszuwählende Eingänge/Credentials als unkonfiguriert.
- Das generierte JSON enthält keinen Hardwareausgang, MQTT-Eingang, Command-Pfad, Token, Home-ID, Seriennummer oder Service-ID.
- Ein Plug-in-Ereignis verändert weder ESS noch EVCS und erzeugt höchstens einen veröffentlichten Shadow-Plan.
- Home Assistant zeigt aktuellen Status und zukünftige Zyklen; es kann keinerlei Befehl zurücksenden.
- Ein gültiger Plan verwendet nur Preise bis `0.30 EUR/kWh`, mindestens `6 A`, Anlagenheadroom und die bestehende Mobilitätsperiodenbilanz.
- Nicht erreichbare Ziele sind `PLAN_PARTIAL` oder `PLAN_INFEASIBLE`; fehlende oder unzuverlässige Eingaben sind `PLAN_INVALID`.
- Der Operator hat den Shadow-Flow drei bis sieben Tage beobachtet, bevor ein Folgeplan für Prognose oder Hardwaresteuerung begonnen wird.
