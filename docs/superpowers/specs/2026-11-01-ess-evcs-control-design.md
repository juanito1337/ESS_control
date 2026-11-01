# ESS- und EVCS-Steuerung – Konzeptentwurf

**Datum:** 2026-11-01
**Status:** Entwurf zur Freigabe
**Zielsystem:** Cerbo GX mit Venus OS Large, Victron ESS, Victron EV Charging Station NS 32 A, Tibber und Home Assistant

## Ergebnis der Live-Prüfung

Die gekoppelte EV Charging Station wird auf dem Cerbo als genau ein
`com.victronenergy.evcharger`-Service erkannt. Die installierte offizielle
Victron-Palette stellt diese Node-Typen bereit:

- `victron-input-evcharger`
- `victron-output-evcharger`

Aktuell sind insbesondere folgende Pfade verfügbar:

| Pfad | Lesen | Schreiben | Bedeutung |
| --- | --- | --- | --- |
| `/Mode` | ja | ja | `0` Manual, `1` Auto, `2` Schedule |
| `/SetCurrent` | ja | ja | Sollstrom im manuellen Modus |
| `/StartStop` | ja | ja | `0` Stop, `1` Start |
| `/Status` | ja | nein | getrennt, verbunden, lädt, wartet, Fehler usw. |
| `/Ac/Power` | ja | nein | gesamte Ladeleistung |
| `/Ac/L1/Power` bis `/Ac/L3/Power` | ja | nein | Leistung je Phase |
| `/Current` | ja | nein | tatsächlicher Ladestrom |
| `/Session/Energy` | ja | nein | Energie der laufenden Sitzung |
| `/Session/Time` | ja | nein | Dauer der laufenden Sitzung |

Damit ist die EVCS technisch über Node-RED steuerbar. Der derzeit auf dem Cerbo
deployte Testflow enthält jedoch keinen EVCS-Ausgang und steuert die Station
nicht. Es wurde noch kein EVCS-Schreib- oder Fahrzeugtest durchgeführt.

## Bereits festgelegte Produktregeln

- Das Anschließen des Fahrzeugs startet niemals sofort eine Netzladung.
- Pro angeschlossener Sitzung werden zunächst 10 kWh bis zum nächsten Werktag
  um 07:00 Uhr angestrebt.
- Netzstrom darf nur bis zu einem Tibber-Gesamtpreis von 0,30 EUR/kWh verwendet
  werden. Geeignete Intervalle werden aufsteigend nach Preis belegt.
- Reichen günstige Intervalle nicht, wird nur eine Teilmenge geplant und
  `PLAN_PARTIAL` gemeldet. Es gibt keinen teuren automatischen Notfall-Fallback.
- PV darf direkt ins Fahrzeug geladen werden.
- Die stationäre Batterie darf das Fahrzeug versorgen, insbesondere um vor
  erwarteter PV-Erzeugung Kapazität freizumachen. Sie darf dabei nie unter die
  gültige ESS-Untergrenze entladen werden.
- Es wird niemals ein Batterieexport ins Netz angefordert und niemals ein
  negativer Grid-Setpoint geschrieben.
- Home Assistant dient ausschließlich der Anzeige und erhält keine
  Command-Topics.
- Vor einem späteren echten Node-RED-Executor wird Dynamic ESS ausgeschaltet.
- Außerhalb geplanter Ladefenster bleibt das normale ESS für den
  Eigenverbrauch zuständig.

Eine Mobilitätsperiode wird durch ihre lokale 07:00-Uhr-Deadline identifiziert.
Ab- und erneutes Anstecken vor derselben Deadline erzeugt kein zweites
10-kWh-Ziel. Eine neue Periode beginnt erst nach der abgelaufenen Deadline.

## Ziele

1. Einen gemeinsamen, erklärbaren 15-Minuten-Plan für Hausbatterie und EV
   berechnen.
2. Die 10-kWh-Mobilitätsreserve möglichst aus PV und den billigsten zulässigen
   Tibber-Intervallen bereitstellen.
3. Hausanschluss-, Phasen-, Batterie-, BMS- und EVCS-Grenzen jederzeit
   einhalten.
4. Den vollständigen Zukunftsplan read-only in Home Assistant darstellen.
5. Planung und Hardwareausführung strikt trennen.
6. Jede spätere Schreibaktion journalisieren, zurücklesen, zeitlich begrenzen
   und restaurieren.

## Nichtziele der ersten Stufe

- Keine automatische EVCS-Steuerung.
- Keine automatische ESS-Steuerung.
- Keine Fahrzeug-Cloud-API und kein direkt gelesener Tesla-SoC.
- Kein Batteriehandel und keine Batterieeinspeisung ins Netz.
- Keine Home-Assistant-Befehle.
- Keine Änderung am bereits geprüften `flows-cerbo-test.json`.

## Artefakttrennung

```text
flows-cerbo-test.json       bestehender begrenzter Minimum-SoC-Test
flows-ess-shadow.json       neuer read-only Batterie-/EV-Planer
flows-ess-executor.json     spätere, getrennte Hardwareausführung
```

Der bestehende Cerbo-Testflow wird bis zum abgeschlossenen Hardwaretest
eingefroren. Der Shadow-Flow enthält physisch keine `victron-output-*`-Nodes,
kein `mqtt in` und keine Command-Topics.

## Architektur

```text
Tibber-Preise ────────────────┐
PV-/Verbrauchsprognose ───────┤
Cerbo: SoC, PV, Last, Netz ───┤
EVCS: Status, Leistung, kWh ──┼─> 15-Minuten-Shadow-Planner
Abfahrt / Zielenergie ────────┘             │
                                             ├─> ESS-Plan
                                             ├─> EV-Ladeplan
                                             ├─> Status/Ereignisse
                                             └─> MQTT → Home Assistant

später, nach Freigabe:

freigegebener Plan ─> Safety Supervisor ─> ESS-Schedule-Adapter
                                      └───> EVCS-Adapter
```

### Planner

Der Planner ist eine reine, deterministische Berechnung ohne Hardwarezugriff.
Er normalisiert Preise und Prognosen auf reale 15-/60-Minuten-Intervalle und
erzeugt eine Energie- und SoC-Trajektorie.

### Safety Supervisor

Der Safety Supervisor prüft Datenalter, Eigentümerkonflikte, Grenzen,
Journalzustand, Readback und Ablaufzeiten. Er ist die einzige Komponente, die
einem späteren Executor Aktionen erlauben darf.

### Adapter

- Der ESS-Adapter verwendet später bevorzugt Victrons eingebaute Scheduled
  Charge Levels statt einer dauerhaften Minimum-SoC-Manipulation.
- Der EVCS-Adapter verwendet später ausschließlich `Manual`, `SetCurrent` und
  `StartStop` der offiziellen Victron-Palette.
- Der MQTT-Adapter veröffentlicht nur bereinigte Anzeigeinformationen.

## Benötigte Eingaben

### Pflichtdaten

- Tibber-Preisintervalle mit exakter Start- und Endzeit
- aktueller Hausbatterie-SoC und Basis-Mindest-SoC
- nutzbare Batteriekapazität in kWh
- maximale Batterie-Lade- und Entladeleistung
- aktuelle Hauslast, PV-, Netz- und Batterieleistung
- EVCS verbunden/getrennt, Status, Modus, Ist-/Sollstrom
- EVCS-Gesamt- und Phasenleistung
- EVCS-Sitzungsenergie und -dauer
- ein-/dreiphasiger Betrieb und tatsächlich zulässiger Maximalstrom
- Hausanschluss- und Phasengrenzen
- Datenalter und aktiver Control Owner

### Planparameter

```text
EV_SESSION_TARGET_KWH       10
EV_DEPARTURE_WEEKDAY        07:00 Europe/Berlin
EV_MAX_PRICE_EUR_PER_KWH     0.30
EV_MIN_CURRENT_A             6
EV_MAX_CURRENT_A            16   # vorläufige Annahme
EV_MAX_POWER_KW             11   # vorläufige Annahme: Tesla 3x16 A
```

Der Fahrzeug-SoC ist über die EVCS nicht verfügbar. In der ersten Version wird
deshalb die seit Anschluss geladene Sitzungsenergie gegen das 10-kWh-Ziel
gerechnet. Eine spätere Tesla-API ist optional und nicht Voraussetzung.

## Planungslogik

1. Preise, PV und Verbrauch zeitzonensicher normalisieren; DST, Lücken,
   Duplikate und fehlendes `tomorrow` explizit behandeln.
2. Beim Anschluss eine neue EV-Sitzung erkennen, aber keine Aktion auslösen.
3. Deadline auf den nächsten Werktag um 07:00 Uhr bestimmen.
4. Erwartete direkte PV-Energie bis zur Deadline berechnen. Für den Fall
   `EV_BATTERY` zusätzlich die PV-/Last- und Hausbatterie-Trajektorie über die
   Abfahrt hinaus bis mindestens zum lokalen Tagesende simulieren. Nur so kann
   bewertet werden, ob die morgens entnommene Energie mit Sicherheitsmarge
   voraussichtlich wieder solar nachgeladen wird.
5. Sinnvoll verfügbare Energie der Hausbatterie bestimmen. Der dynamische
   EV-Batterie-Floor darf nie unter dem normalen ESS-Mindest-SoC liegen. Bei
   schwacher/unsicherer PV-Prognose bleibt eine größere Reserve stehen.
6. Verbleibenden EV-Bedarf berechnen.
7. Tibber-Intervalle bis zur Deadline nach Gesamtpreis sortieren und nur Slots
   bis 0,30 EUR/kWh verwenden. Derselbe Preisdeckel gilt auch für
   Hausbatterie-Netzladung, soweit deren Energie später für das EV vorgesehen
   ist.
8. EV- und stationäre Batterieladung gemeinsam auf Slots verteilen, sodass
   Hausanschluss- und Phasengrenzen nicht doppelt belegt werden.
9. Mit dem gewählten Plan die gesamte Energie- und SoC-Trajektorie erneut
   simulieren.
10. Nichterreichbare Ziele als `PLAN_PARTIAL` oder `PLAN_INFEASIBLE` mit
    fehlenden kWh ausgeben; niemals Grenzen still überschreiten.

### Energiequellen und Aktionen

Zulässige EV-Aktionen:

- `EV_OFF`
- `EV_PV_SURPLUS`
- `EV_GRID_CHEAP`
- `EV_BATTERY`

Zulässige ESS-Aktionen:

- `ESS_NORMAL`
- `ESS_GRID_CHARGE`
- `ESS_HOLD_FOR_EV`

Es existiert keine Aktion `BATTERY_EXPORT`.

### Prioritäten

1. elektrische, BMS-, Phasen- und Hausanschlussgrenzen
2. gültiger ESS-Mindest-SoC und Reserve
3. 10-kWh-Mobilitätsziel bis 07:00 Uhr
4. aktueller Hausverbrauch
5. direkte PV-Nutzung
6. billigste zulässige Tibber-Intervalle
7. weitere Kosten-/Komfortoptimierung

Wenn Hausbatterie und Auto dasselbe günstige Intervall benötigen, erhält das
10-kWh-Mobilitätsziel zunächst die erforderliche Leistung. Verbleibende
Anschlussleistung kann die Hausbatterie laden. Diese Regel ist vor
Implementierung noch ausdrücklich freizugeben.

Die Energiequelle eines Slots ist eine geplante bilanzielle Zuordnung, keine
physikalisch beweisbare Herkunft einzelner Batteriekilowattstunden.

## Shadow-Planner-Zustände

```text
PLANNING
  ├─> PLAN_VALID
  ├─> PLAN_PARTIAL
  └─> PLAN_INVALID

orthogonal dazu:

EV_ABSENT
  └─> EV_CONNECTED_WAIT
        └─> EV_TARGET_SATISFIED
```

Der ESS-Plan wird auch ohne angeschlossenes Fahrzeug erzeugt. Jede Änderung an
Preis, PV-/Lastprognose, SoC, EV-Verbindung, Session-Energie oder Datenalter
löst eine Neuberechnung aus.

Jeder Slot enthält:

- Start und Ende
- Tibber-Preis
- EV-Aktion und Energiequelle
- EV-Strom, Leistung und kWh
- ESS-Aktion und Ladeleistung
- erwarteten Hausbatterie-SoC am Anfang und Ende
- erwartete Restenergie zum EV-Ziel
- Kosten und Entscheidungsbegründung
- Prognosequalität und Datenalter

## Späterer Executor-Zustandsautomat

```text
DISARMED
  └─> ARMED_WAIT
        └─> PREPARING
              └─> JOURNAL_SAVED
                    └─> RUNNING_PV | RUNNING_GRID | RUNNING_BATTERY
                          └─> STOPPING
                                └─> RESTORING
                                      └─> COMPLETE

jeder Fehler ─> STOPPING ─> RESTORING ─> FAULT
```

### Sichere EVCS-Schreibfolge

1. Frische Telemetrie, Fahrzeugverbindung, Plan, Preis und exklusiven
   Control Owner prüfen.
2. Baseline aus EVCS-Modus, Sollstrom und Start/Stopp sowie den verwendeten
   ESS-Schedule-Slots erstellen.
3. Pending-Session in ein Zwei-Slot-Journal schreiben und exakt zurücklesen.
4. Benötigte ESS-Halte-/Ladebedingung setzen und zurücklesen.
5. EVCS-Modus auf `Manual` setzen und zurücklesen.
6. Sollstrom auf den freigegebenen Wert setzen und zurücklesen.
7. `StartStop=1` setzen und Status, Strom, Phasen- sowie Gesamtleistung
   rücklesen.
8. Während der Sitzung Netz-, Batterie- und EV-Leistung laufend prüfen.
9. Bei Ziel, Slotende, Preisüberschreitung, Fahrzeugtrennung, manueller
   Änderung, veralteten Daten oder Fehler sofort stoppen.
10. `StartStop=0` setzen, Leistung nahe null bestätigen und alle Baselines
    wiederherstellen.
11. Erst nach bestätigtem Restore das Journal auf `completed` setzen.

Manuelle Stopps oder externe Änderungen werden niemals automatisch
überfahren. Sie führen zu `EXTERNAL_CONTROL_CONFLICT` und stoppen weitere
Writes.

Neue Start-/Leistungswrites benötigen stets Live-Freigabe, frische Daten,
gültigen Preis und ein gültiges Sessionticket. Stop und Recovery bleiben durch
das bestätigte Pending-Sessionticket autorisiert, auch wenn Live-Freigabe,
Preis oder Telemetrie inzwischen fehlen. Kann Stop oder Restore nicht exakt
zurückgelesen werden, wechselt der Controller in
`MANUAL_RECOVERY_REQUIRED` statt einen Erfolg zu behaupten.

## Kritische Schutzregeln

- Plug-in allein darf niemals laden.
- Der Shadow-Flow enthält null Hardwareausgänge.
- Der Executor besitzt keine Initialwerte an Ausgängen.
- Jeder erstmalige Write benötigt bestätigtes Pending-Journal.
- Jeder Write benötigt exaktes Readback.
- Dynamic ESS und EVCS-Automatik sind während Node-RED-Ausführung aus.
- EVCS-Autostart und interne EVCS-Zeitpläne sind deaktiviert; eine
  Tesla-interne Ladeplanung ist deaktiviert oder umfasst das gesamte von
  Node-RED nutzbare Fenster.
- Keine negativen Grid-Setpoints und kein Exportbefehl. Physikalischer
  PV-Überschuss darf weiterhin einspeisen; eine perfekte Herkunftstrennung
  paralleler PV-/Batterieflüsse ist nicht möglich. Unerwartete gleichzeitige
  Batterieentladung und Netzeinspeisung wird als Konflikt behandelt.
- Die stationäre Batterie bleibt über ihrer gültigen Untergrenze.
- Bei `EV_GRID_CHEAP` wird unerwartete Batterieentladung erkannt; die
  EV-Leistung wird reduziert oder gestoppt.
- PV, Hausbatterie und Netz werden energetisch nicht doppelt gezählt.
- MQTT-Ausfall beeinflusst Planung, Stop und Restore nicht.
- Home Assistant kann keine Aktion auslösen.

## Ausfallverhalten und bekannte Grenze

Im manuellen EVCS-Modus kann ein laufender Ladevorgang bei einem unmittelbaren
Cerbo-/Node-RED-Ausfall weiterlaufen, bis Fahrzeug oder EVCS ihn beendet.
Boot-Recovery kann erst nach Rückkehr des Cerbo stoppen und restaurieren. Das
ist primär ein Kosten- und Kontrollrisiko; elektrische Grenzen der EVCS und
des Fahrzeugs bleiben bestehen.

Vor automatischem Produktivbetrieb muss daher eine unabhängige Endbegrenzung
konkret nachgewiesen und getestet werden, beispielsweise ein stationseitiger
Zeitplan/Timeout oder eine andere unabhängig wirksame Abschaltung.
Boot-Recovery allein genügt nicht. Diese unabhängige Begrenzung ist ein harter
Freigabeblocker für Stufe 5. Bis dahin sind EVCS-Livetests kurz, manuell
beaufsichtigt und beginnen bei 6 A.

## MQTT und Home Assistant

```text
ess_control/cerbo/availability
ess_control/cerbo/status
ess_control/cerbo/plan
ess_control/cerbo/event
```

- keine Command-Topics
- kein `mqtt in`
- keine Tokens, Home-IDs, Seriennummern oder rohen Fehlermeldungen
- getrennte Brokerkonten: Cerbo publish-only, Home Assistant und Monitor
  subscribe-only
- Availability retained mit LWT, QoS 1
- Status nicht retained, QoS 1 und `expire_after`
- Plan nicht retained, mit `valid_until`; bei Home-Assistant-Birth und neuer
  `plan_id` erneut veröffentlichen
- Ereignisse nicht retained, QoS 1

Home Assistant zeigt mindestens:

- EVCS verbunden, Modus und Status
- aktuelle Leistung, Strom und Sitzungsenergie
- Hausbatterie-SoC und Mindest-SoC
- aktueller Tibber-Preis
- nächster EV-Ladestart und Ladeende
- geplante EV-Energie aus PV, Netz und Hausbatterie
- Ziel 10 kWh, fehlende kWh und Planstatus
- zukünftige Ladezyklen als Tabelle
- Control Owner, Datenalter und Fehlerstatus

## Stufenplan

### Stufe 0 – vorhandenen ESS-Test abschließen

Den begrenzten Minimum-SoC-Test real durchführen und Restore bestätigen.

### Stufe 0.5 – Zugang und Geheimnisse absichern

Tibber-Token rotieren, Geheimnisse aus Function-Code entfernen,
Node-RED-Adminzugang absichern und getrennte MQTT-ACLs einrichten.

### Stufe 1 – EVCS-Beobachter

EVCS-Daten ausschließlich lesen, normalisieren und bereinigt debuggen. Keine
Ausgangsnodes.

### Stufe 2 – gemeinsamer Shadow-Planner

`flows-ess-shadow.json` mit Batterie-/EV-Trajektorie und MQTT-/HA-Ausgabe
entwickeln. Drei bis sieben Tage ohne Writes vergleichen.

### Stufe 3 – begrenzter EVCS-Livetest

Separater Flow, manuelles ARM, 6 A, wenige Minuten, Journal, Readback und
Restore. Fahrzeug und Anlage ständig beobachten.

### Stufe 4 – ESS-/EV-Executor

Victron Scheduled Charge Levels und EVCS gemeinsam ausführen, zunächst
weiterhin manuell armbar.

### Stufe 5 – Produktivautomatik

Erst nach erfolgreichen Shadow- und Hardwaretests sowie geklärtem unabhängigem
EVCS-Timeout automatisch planen und ausführen.

## Akzeptanzkriterien

- 15- und 60-Minuten-Tarife sowie 23-/25-Stunden-Tage funktionieren.
- Es werden immer die billigsten passenden Slots bis höchstens 0,30 EUR/kWh
  gewählt.
- Ziel sind 10 kWh bis 07:00 Uhr; nicht erreichbare Ziele werden erklärt.
- Fahrzeuganschluss allein startet keine Ladung.
- Shadow-Flow besitzt keine Hardwareausgänge.
- EV-Leistung bleibt zwischen freigegebenem 6-A-Minimum und Anlagenmaximum.
- Sollstrom wird ganzzahlig in Ampere geplant; bei dreiphasigem Betrieb sind
  3 x 6 A beziehungsweise rund 4,1 kW die kleinste reguläre Ladeleistung.
- Alle Phasen- und Anschlussgrenzen werden eingehalten.
- Hausbatterie bleibt oberhalb der gültigen Untergrenze.
- Geplanter Batterieexport ist immer null.
- Externe oder manuelle Änderungen stoppen den Executor.
- Neustart und Fehler an jedem Schreibschritt führen zu Stop/Restore oder einem
  klaren manuellen Recovery-Zustand.
- MQTT/HA enthält keine Geheimnisse und keine Steuerpfade.

## Noch zu bestätigende Anlagendaten

- Tesla-Modell/Baujahr und bestätigte maximale AC-Leistung
- tatsächlich genutzte Phasen und Hausanschlusslimit
- nutzbare Kapazität sowie Lade-/Entladeleistung der Hausbatterie
- dynamischer Batterie-Floor und notwendige Prognosemarge
- Verhalten an Wochenenden und Feiertagen
- Quelle der PV- und Verbrauchsprognose
- Umgang mit einer Tesla-internen Ladeplanung
- unabhängig wirksamer EVCS-Timeout für Cerbo-Ausfall

## Später konkret zu spezifizierende ESS-Schedule-Felder

Der Executor reserviert erst nach gesonderter Freigabe ausgewählte Victron-
Schedule-Slots. Vor jeder Änderung werden alle fünf Slot-Baselines gesichert:

```text
/Settings/CGwacs/BatteryLife/Schedule/Charge/{0..4}/Day
/Settings/CGwacs/BatteryLife/Schedule/Charge/{0..4}/Start
/Settings/CGwacs/BatteryLife/Schedule/Charge/{0..4}/Duration
/Settings/CGwacs/BatteryLife/Schedule/Charge/{0..4}/Soc
/Settings/CGwacs/BatteryLife/Schedule/Charge/{0..4}/AllowDischarge
```

Slotreservierung, `AllowDischarge`-Semantik, Readback und Restore werden in der
Executor-Spezifikation vollständig festgelegt und getestet; `ESS_HOLD_FOR_EV`
ist bis dahin nur ein Planbegriff und keine freigegebene Hardwareaktion.
