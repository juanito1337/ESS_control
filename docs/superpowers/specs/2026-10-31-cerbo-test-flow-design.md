# Cerbo-GX-Testflow – Design

**Datum:** 2026-10-31
**Status:** Entwurf zur Freigabe
**Gewählte Richtung:** Eigenständiger Cerbo-Testflow

## Absicht

Der neue Flow soll auf einem Cerbo GX mit Venus OS Large zunächst gefahrlos
beobachtet und anschließend bewusst für einen kurzen, begrenzten Ladetest
freigegeben werden können. Langfristiges Ziel ist günstiges Netzladen anhand
von Tibber-Preisen, ohne die normale ESS-Eigenverbrauchsregelung oder eine
Entladestrategie zu übernehmen.

Der bestehende `flows.json` bleibt unverändert. Der Testflow wird als
eigenständige Importdatei `flows-cerbo-test.json` geliefert.

## Ziele

- Import und Deploy sind standardmäßig reine Beobachtung ohne Schreibzugriff.
- Der Flow benötigt nur Node-RED-Core-Nodes und die mit Venus OS Large
  ausgelieferte Victron-Palette.
- Tibber wird über einen normalen HTTP-Request angesprochen; PowerSaver,
  Dashboard, Pushbullet, VRM-Zusatznodes, CronPlus und Deglitch entfallen.
- Stunden- und Viertelstundenpreise werden über `startsAt` verarbeitet.
- Ein echter Ladetest erfordert zwei unabhängige Handlungen:
  `ALLOW_LIVE_WRITES=true` in der lokalen Konfiguration und anschließend den
  manuellen Inject `LIVE-TEST ARM`.
- Der Live-Test darf ausschließlich den ESS-Mindest-SoC
  `/Settings/CGwacs/BatteryLife/MinimumSocLimit` vorübergehend anheben.
- Der vorher gelesene Mindest-SoC wird nach dem Test wiederhergestellt.
- Ziel-SoC, Laufzeit, Preisschranke, Datenalter und maximaler SoC-Sprung sind
  begrenzt und validiert.
- Entscheidungen und Sperrgründe sind in Debug-Ausgaben nachvollziehbar.

## Nichtziele

- Keine produktionsreife vollautomatische Ladeoptimierung in dieser Stufe.
- Keine Entladesteuerung, kein „Hold“, keine Überschusslogik und keine
  Veränderung von BatteryLife-/ESS-Zuständen.
- Kein Schreiben von AC-Leistungssollwerten, Lade-/Entladestromgrenzen,
  Wechselrichtermodus oder Relais.
- Keine automatische Aktivierung von Netzladen oder Änderung der vorhandenen
  ESS-Konfiguration.
- Keine VRM-Prognosen oder Berechnung historischer Batteriekosten.
- Kein grafisches Dashboard; Node-RED-Debug und Node-Status reichen für den
  ersten Test.

## Anti-Ziele

Ein technisch funktionierender Flow gilt dennoch als fehlgeschlagen, wenn er
beim Import/Deploy schreibt, Geheimnisse enthält, bei fehlenden/stalen Daten
weiterlädt, einen fremden ESS-Zustand erzwingt, nach Testende den vorherigen
Mindest-SoC nicht wiederherstellt oder Community-Nodes voraussetzt.

## Betrachtete Ansätze

### 1. Bestehenden Flow reparieren

Vorteil: Ein Teil der vorhandenen Oberfläche und Prognoselogik bliebe erhalten.
Nachteil: Der Flow enthält Legacy-PowerSaver-Konfiguration, viele externe
Pakete, harte Geräteinstanzen, sechs gekoppelte Datenpfade sowie aktive Lade-,
Halte- und Entladelogik. Für einen ersten Cerbo-Test wäre der Prüfbereich zu
groß.

### 2. Eigenständiger Cerbo-Testflow – gewählt

Der Testflow wird klein, unabhängig und standardmäßig passiv aufgebaut. Er
beobachtet reale Tibber- und Victron-Daten, besitzt einen klaren Zustandsautomaten
und erlaubt erst nach expliziter Freigabe einen kurzzeitigen Mindest-SoC-Test.
Dies ist der beste Kompromiss aus realitätsnahem Test und begrenztem Risiko.

### 3. Manueller Hardwaretest ohne Tibber

Vorteil: Kleinster möglicher Hardware-Prüfpfad. Nachteil: Er prüft weder die
Preisabfrage noch die spätere Freigabelogik und erzeugt anschließend einen
zweiten Integrationsschritt. Daher nicht gewählt.

## Abhängigkeiten und Zielumgebung

- Cerbo GX mit Venus OS Large und aktivem Node-RED.
- Standard-Nodes: `inject`, `function`, `http request`, `json`, `switch`,
  `change`, `debug`, `catch`, `status`, `file`, `delay`/`trigger` soweit nötig.
- Victron-Nodes: ein SoC-Eingang, ein ESS-Mindest-SoC-Eingang und genau ein
  ESS-Mindest-SoC-Ausgang.
- Keine npm- oder Palette-Installation für den importierten Flow.
- Der Benutzer wählt die realen Victron-Services nach dem Import im Editor aus;
  keine Geräteinstanz aus dem Ursprungsflow wird übernommen.

## Artefakte und Quellstruktur

- `flows-cerbo-test.json`: generierter, direkt importierbarer Testflow.
- `src/cerbo-test/price.mjs`: reine Preisnormalisierung und Auswahl günstiger
  Intervalle.
- `src/cerbo-test/controller.mjs`: reiner Zustandsautomat und Sicherheitsregeln.
- `scripts/build-cerbo-test-flow.mjs`: bettet geprüfte Funktionen samt dünnen
  Node-RED-Adaptern in das Flow-JSON ein.
- `tests/price.test.mjs`: Stunden-, Viertelstunden-, DST-, Lücken- und
  Mehrfach-Haushalt-Fälle.
- `tests/controller.test.mjs`: Freigabe-, Grenz-, Timeout-, Fehler- und
  Wiederherstellungsfälle.
- `tests/flow-structure.test.mjs`: Graph- und Sicherheitsinvarianten des
  erzeugten JSON.
- `CERBO_TEST.md`: Import, lokale Konfiguration, Dry-Run, Live-Test,
  Beobachtung, Abbruch und manuelle Rücksetzung.

Die Build- und Testwerkzeuge verwenden nur Node.js-Bordmittel. Im Flow ist die
benötigte JavaScript-Logik eingebettet; auf dem Cerbo werden keine zusätzlichen
Quelldateien oder Module benötigt.

## Lokale Konfiguration

Das Repository enthält ausschließlich sichere Platzhalter. Vor einem echten
Test werden im Cerbo-Editor lokal gesetzt:

- `TIBBER_TOKEN`: Pflicht für reale Preise; niemals committen oder öffentlich
  exportieren.
- `TIBBER_HOME_ID`: Pflicht, sobald das Konto mehr als einen Haushalt liefert.
- `MAX_PRICE_EUR_PER_KWH`: kein Repository-Default; ohne bewussten Wert bleibt
  der Live-Test gesperrt.
- `ALLOW_LIVE_WRITES`: Default `false`.
- `TEST_TARGET_SOC`: Default `60` Prozent.
- `MAX_SOC_INCREASE`: Default und harte Obergrenze `5` Prozentpunkte relativ
  zum beim Start gemessenen Batterie-SoC; zulässiger Bereich `1..5`.
- `LIVE_TEST_MINUTES`: Default und harte Obergrenze `15`, zulässiger Bereich
  `1..15`.
- `CHEAP_WINDOW_MINUTES`: Default `60`.
- `LOOKAHEAD_HOURS`: Default `12`.
- `MAX_SOC_AGE_SECONDS`: Default `60`.
- `MAX_PRICE_AGE_SECONDS`: Default `600`.
- `STATE_FILE_PREFIX`: Default `/data/home/nodered/.node-red/ess-cerbo-test-state`; daraus entstehen
  die beiden Journaldateien `-a.json` und `-b.json`.

Numerische Werte müssen endlich und innerhalb der dokumentierten Grenzen sein.
Ein fehlender oder noch als Platzhalter erkannter Wert sperrt Live-Schreiben,
nicht jedoch den Dry-Run.

## Preisverarbeitung

Der Flow fragt Tibbers `today`- und `tomorrow`-Intervalle per GraphQL ab. Er
wählt anhand der konfigurierten Home-ID den richtigen Haushalt, vereinigt und
dedupliziert die Intervalle über `startsAt` und sortiert sie zeitlich.

Für den Zeitraum von jetzt bis `LOOKAHEAD_HOURS` werden die günstigsten
Intervalle ausgewählt, bis insgesamt mindestens `CHEAP_WINDOW_MINUTES`
abgedeckt sind. Die Intervalle müssen nicht zusammenhängen. Die tatsächliche
Intervalllänge wird aus aufeinanderfolgenden `startsAt`-Werten ermittelt; 15-
und 60-Minuten-Daten sind erlaubt. Nicht endliche Preise, ungültige Zeitstempel,
Lücken, Überlappungen oder eine mehrdeutige Haushaltsauswahl machen die Daten
für Live-Schreiben unbrauchbar.

„Jetzt günstig“ gilt nur, wenn das aktuelle Intervall ausgewählt ist und sein
Bruttopreis kleiner oder gleich `MAX_PRICE_EUR_PER_KWH` ist. Der Dry-Run zeigt
den nächsten günstigen Zeitraum auch dann an, wenn Live-Schreiben nicht erlaubt
ist.

## Steuerung und Zustandsautomat

### `DISARMED`

Startzustand. Preise und Victron-Werte werden gelesen und bewertet. Es gibt
keine Verbindung zu einem Schreibbefehl. Ein Deploy allein kann diesen Zustand
nicht verlassen.

### `ARMED`

Wird ausschließlich durch den manuellen Inject `LIVE-TEST ARM` erreicht.
Voraussetzungen:

- `ALLOW_LIVE_WRITES` ist exakt `true`.
- Konfiguration und Tibber-Auswahl sind vollständig.
- SoC und aktueller Mindest-SoC sind frisch, endlich und `0..100`.
- Persistenztest des State-Files war erfolgreich.
- Es läuft keine nicht abgeschlossene frühere Session.

`ARMED` wartet höchstens zwölf Stunden auf ein freigegebenes günstiges
Intervall. Bis dahin erfolgt kein Schreibzugriff. Manuelles `DISARM / RESTORE`
beendet den Zustand sofort.

### `CHARGING_TEST`

Vor dem ersten Schreiben wird atomar eine Session mit Baseline-Mindest-SoC,
Ziel, Startzeit und harter Deadline im Zwei-Slot-Journal gespeichert. Erst nach
erfolgreicher Bestätigung des Dateischreibens wird der Mindest-SoC gesetzt.

„Atomar“ wird ohne Shell-Befehl als Zwei-Slot-Journal umgesetzt: Ein neuer
Datensatz mit Schema-Version und monotoner Sequenznummer wird in den jeweils
inaktiven Slot geschrieben und vollständig zurückgelesen. Der vorherige gültige
Slot bleibt dabei erhalten. Erst wenn der neue Datensatz exakt und plausibel
zurückgelesen wurde, darf eine Hardwareaktion folgen.

Das Schreibziel ist:

`min(TEST_TARGET_SOC, aktueller SoC + MAX_SOC_INCREASE)`

Die Fünf-Punkte-Grenze bezieht sich auf den gewünschten Anstieg des gemessenen
Batterie-SoC, nicht auf die Differenz zwischen altem und temporärem
Mindest-SoC. Der temporäre Mindest-SoC kann daher deutlich über der Baseline
liegen, endet aber spätestens nach 15 Minuten. Es wird nur geschrieben, wenn
das Ziel echt über SoC und Baseline liegt.
Der Ausgang besitzt keinen Initialwert und erhält nur validierte Zahlen
zwischen `0` und `100`. Der Flow verändert weder BatteryLife-State noch
Grid-Setpoint. Ob die vorhandene ESS-Konfiguration daraufhin tatsächlich aus
dem Netz lädt, wird beobachtet und nicht erzwungen.

### `RESTORING`

Der gespeicherte Baseline-Mindest-SoC wird geschrieben und über den
Mindest-SoC-Eingang zurückgelesen. Erst bei passender Rücklesung wird die
Sessiondatei als abgeschlossen markiert.

Restoration wird ausgelöst durch:

- Ziel-SoC erreicht,
- Ablauf von `LIVE_TEST_MINUTES`,
- manuelles `DISARM / RESTORE`,
- veraltete oder ungültige SoC-/Preisdaten,
- HTTP-, Parser- oder Controllerfehler,
- nicht mehr günstiges oder zu teures aktuelles Intervall.

### `FAULT`

Ein Fehler wird mit Grund ausgegeben. Falls bereits geschrieben wurde, hat die
Wiederherstellung Vorrang. Bei fehlgeschlagener Rücklesung folgen höchstens
drei Wiederholungen mit begrenztem Abstand; danach bleibt die Sessiondatei als
„restore pending“ erhalten und die Dokumentation fordert eine manuelle
Rücksetzung am Cerbo.

Während eines Testlaufs darf kein anderer Flow, Regler oder Benutzer den
Mindest-SoC verändern. Weicht die Rücklesung außerhalb eines erwarteten
Controller-Übergangs von Ziel und Baseline ab, gilt das als konkurrierender
Schreiber. Ist der Wert bereits die Baseline, wird die Session beendet;
ansonsten stoppt der Flow alle weiteren Schreibversuche, meldet den Konflikt
und verlangt eine manuelle Klärung, damit er keine neuere bewusste Änderung
überschreibt.

## Neustart- und Persistenzverhalten

Beim Start liest der Flow zuerst beide Journaldateien und verwendet den
gültigen Datensatz mit der höchsten Sequenznummer. Eine gültige Session mit
`restore pending` blockiert alle neuen Tests und löst die Wiederherstellung des
gespeicherten Baseline-Werts aus. Diese Wiederherstellung ist die einzige
zulässige Schreibaktion bei `ALLOW_LIVE_WRITES=false`: Sie schließt eine zuvor
explizit autorisierte Session sicher ab. Ohne pending Session bleibt ein Deploy
vollständig passiv.

Zwei fehlende Dateien bedeuten „keine Session“ und verursachen keinen
Schreibzugriff. Ist nur ein Slot beschädigt, wird der andere gültige Slot
verwendet. Zwei beschädigte oder unplausible Slots führen zu `FAULT` und
blockieren Live-Schreiben; sie dürfen niemals einen Wert an den ESS-Ausgang
liefern.

Wenn das Zwei-Slot-Journal unter `/data` nicht sicher geschrieben und wieder
gelesen werden kann, bleibt Live-Schreiben deaktiviert. Der Dry-Run funktioniert
weiter.

## Datenfluss und Bedienung

1. Ein Core-Inject fragt beim Start und danach in einem begrenzten Intervall
   Preise ab; das ist ausschließlich lesend.
2. Victron-Eingänge liefern SoC und aktuellen Mindest-SoC.
3. Preis- und Controllerfunktionen erzeugen einen strukturierten Status mit
   Modus, Datenalter, Preis, nächstem günstigen Intervall, Baseline, Ziel und
   Sperrgrund.
4. `LIVE-TEST ARM` schaltet nur bei vollständig bestandener Vorprüfung auf
   `ARMED`.
5. Genau ein kontrollierter Ausgang schreibt den Mindest-SoC während Test und
   Wiederherstellung.
6. `DISARM / RESTORE` ist jederzeit sichtbar und hat Vorrang vor allen anderen
   Ereignissen.

## Tests und Nachweise

### Preislogik

- Stündliche und viertelstündliche Preislisten liefern dieselbe Zeitabdeckung.
- 23-/25-Stunden-Tage, fehlendes `tomorrow`, ungültige Zahlen, Lücken,
  Duplikate und mehrere Homes werden explizit behandelt.
- Maximalpreis und Datenalter sperren Live-Aktionen.

### Controller

- Default und Deploy bleiben `DISARMED` und erzeugen keine Write-Aktion.
- `ARM` scheitert geschlossen bei jedem fehlenden Preflight-Wert.
- Das Ziel überschreitet weder `TEST_TARGET_SOC` noch SoC plus fünf
  Prozentpunkte.
- Timeout, Ziel, Disarm, Preis-/SoC-Staleness und Fehler führen zur Baseline-
  Wiederherstellung.
- Neustart mit pending Session stellt wieder her; ungültige State-Datei schreibt
  nichts.
- Eine gültige pending Session darf ausschließlich zur Wiederherstellung die
  normale Live-Freigabe überstimmen; ohne Session bleibt Deploy schreibfrei.
- Eine fremde Mindest-SoC-Änderung wird erkannt und nicht blind überschrieben.
- Keine Controlleraktion kann einen BatteryLife-State oder Leistungssollwert
  erzeugen.

### Flow-Struktur

- JSON ist valide, Node-IDs sind eindeutig und alle Wire-Ziele existieren.
- Zulässig sind nur Core- und Victron-Node-Typen.
- Es existiert genau ein physischer Ausgang und dessen Pfad ist ausschließlich
  `MinimumSocLimit`.
- Der Ausgang hat keinen Initialwert.
- Jeder Pfad zum Ausgang führt durch Controller, validierte Persistenz und
  Live-Freigabe.
- Kein Token, keine Site-ID und kein anderes Geheimnis steht im Artefakt.
- Token und Authorization-Header erscheinen weder in Debug-Ausgaben noch in
  Fehlertexten.
- Der Build ist reproduzierbar und erzeugt ohne Änderungen byteidentisches JSON.

## Testlauf auf dem Cerbo

1. Bestehende Cerbo-Flows und aktuelle ESS-/Mindest-SoC-Einstellungen sichern.
2. Venus OS Large, freien Speicher und verfügbare Victron-Nodes prüfen.
3. `flows-cerbo-test.json` importieren, reale Victron-Services auswählen und
   deployen; `ALLOW_LIVE_WRITES=false` belassen.
4. Dry-Run prüfen: reale SoC-/Mindest-SoC-Werte, Tibber-Haushalt, Intervalllänge,
   aktueller Preis und Sperrgrund müssen plausibel sein.
5. Tibber-Token, Home-ID und Maximalpreis nur lokal setzen; Dry-Run erneut
   prüfen.
6. Normalen Mindest-SoC notieren, `ALLOW_LIVE_WRITES=true` setzen und deployen.
   Deploy allein darf weiterhin nichts schreiben.
7. `LIVE-TEST ARM` manuell auslösen und Debug/Remote Console beobachten.
8. Prüfen, ob das SoC-Ziel höchstens fünf Punkte über dem SoC beim Teststart
   liegt und die vorhandene ESS-Regelung tatsächlich lädt.
9. Automatische oder manuelle Wiederherstellung und Rücklesung des Baseline-
   Werts bestätigen.
10. Bei Abweichung `DISARM / RESTORE` auslösen; falls Rücklesung fehlschlägt,
    den zuvor notierten Mindest-SoC in der Cerbo-Oberfläche manuell setzen.

## Akzeptanzkriterien

- Ein Import und Deploy mit Repository-Defaults kann keine ESS-Einstellung
  verändern.
- Dry-Run funktioniert ohne Community-Nodes und erklärt jeden Sperrgrund.
- Der Live-Test kann nur manuell, mit realen frischen Daten und persistierter
  Baseline starten.
- Der Test verändert ausschließlich den Mindest-SoC, fordert höchstens fünf
  Prozentpunkte zusätzlichen Batterie-SoC an und läuft höchstens 15 Minuten.
- Alle normalen und fehlerhaften Endpfade versuchen die verifizierte
  Baseline-Wiederherstellung.
- Der bestehende `flows.json` bleibt byteidentisch.
- Automatisches produktives Laden bleibt ausdrücklich eine spätere Ausbaustufe
  nach Auswertung des Cerbo-Testlaufs.

## Bewusste Builder-Entscheidungen

- Node-Anordnung, Farben und Kommentartexte im Editor dürfen für Lesbarkeit
  gewählt werden.
- Polling-Intervalle dürfen innerhalb vernünftiger API- und Cerbo-Lastgrenzen
  gewählt werden; Sicherheitsalter und harte Deadlines bleiben unverändert.
- Der Generator darf kleine Adapterfunktionen erzeugen, solange die reine
  Preis- und Controllerlogik getrennt testbar bleibt.
