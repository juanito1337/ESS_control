# Roadmap: Tesla automatisch mit Node-RED laden

Stand: 22.11.2026. Diese Roadmap beschreibt die nächsten Entwicklungs- und
Abnahmeschritte. Sie aktiviert keine Ladung und ersetzt keine Anlagenabnahme.

## Ziel und Aufgabenteilung

- Node-RED plant und steuert die Victron-Wallbox.
- Dynamic ESS regelt weiterhin ausschließlich den Hausakku.
- Home Assistant zeigt Plan, tatsächliche Ladung und Fehler und nimmt die
  gewünschten Ladeparameter sowie eine ausdrückliche Automatikfreigabe an.
- Die Vorschau bleibt auch bei ausgeschalteter Ladeautomatik nutzbar.
- Hardwaretests finden ausschließlich gemeinsam mit dem Betreiber statt.

## Vorhandener Stand

Die Tesla-Vorschau berechnet Ziel-SoC, Energiebedarf und günstige Ladefenster.
Ziel, Zeitfenster, nutzbare Kapazität und Wunschpreis sind in Home Assistant
einstellbar. Ein ausdrücklich angeforderter neuer Plan fragt Fleet ab und
verwendet den tatsächlichen Messzeitpunkt.

Die Vorschau hat keine Hardwareausgänge. Der vorhandene Wallbox-Controller
ist ein separater manueller Kurztest: 6 A, standardmäßig 60 Sekunden,
höchstens 120 Sekunden. Er führt die Vorschauintervalle nicht aus.

Zusätzlich existiert ein älterer 10-kWh-Tagesplan. Seine Meldung
`SESSION_RESTART_UNCERTAIN` ist von der Tesla-SoC-Vorschau getrennt. Alte
Planunterlagen, die Dynamic ESS abschalten oder ausschließlich diesen
Tagesplan ausführen lassen, entsprechen nicht mehr der gewählten
Aufgabenteilung.

## 1. Steckverbindung und Ladestand bestätigen

- [ ] Mit tatsächlich eingestecktem Tesla prüfen, dass Wallbox und Fleet die
      Verbindung bestätigen. Die zuletzt gelesenen Werte meldeten abgesteckt;
      daraus folgt noch kein Fehler der Erkennung.
- [ ] Einen neuen SoC einschließlich Original-Messzeit über den Vorschauknopf
      empfangen. Zunächst darf der Betreiber den Tesla manuell aufwecken.
- [ ] Automatisches Aufwecken separat klären: Die Wake-Schaltfläche fehlt
      derzeit. Zusätzliche Tesla-Berechtigungen werden nicht automatisch erteilt.
- [ ] Fahrzeug-Ladelimit und HA-Ladeziel auf Widersprüche prüfen.

**Abnahme:** Ein neuer, plausibler Plan entsteht bei verbundenem Fahrzeug und
einem Ladeziel oberhalb des aktuellen SoC; andernfalls wird der konkrete Grund
angezeigt.

## 2. Einen maßgeblichen Tesla-Plan festlegen

- [ ] Die bestehende SoC-/Zeitfensterplanung als Grundlage der Live-Ausführung
      ausarbeiten. Der alte 10-kWh-Tagesplan darf keine konkurrierenden Befehle
      oder widersprüchlichen Betriebsanzeigen erzeugen.
- [ ] Wunschpreis bevorzugen; reicht die günstige Zeit nicht, wie gewünscht die
      günstigsten verbleibenden Stunden ohne zweite Preisgrenze wählen.
- [ ] Ausweichladung oberhalb des Wunschpreises, erwartete Kosten, fehlende kWh
      und ein unerreichbares Ziel deutlich anzeigen.
- [ ] Ziel-, Preis- und Zeitänderungen auch während einer Sitzung neu berechnen;
      bereits geladene Energie berücksichtigen und veraltete Pläne verwerfen.

**Abnahme:** Derselbe Plan erklärt die Vorschau und die spätere Ausführung.
Der harte Preisstopp des heutigen Kurztests wird nicht unverändert als
Ausweichplan ausgegeben.

## 3. Leistungsbudget und Energiequelle klären

- [ ] Anschluss, Netzzähler, Phasen und Wallbox-Zuleitung mit dem Elektriker
      bestätigen. Hausakkuentladung ins Auto ist je nach Aufbau weiterhin möglich.
- [ ] Die bisher vereinbarten etwa 12–14 kW als konkrete, bestätigte Grenze
      festlegen. Keine Erhöhung auf 20 kW; der generische Testexport enthält
      noch diesen älteren Ausgangswert und ist keine Freigabe dafür.
- [ ] Tatsächlichen Hausverbrauch und gleichzeitige Dynamic-ESS-Ladung bei
      der verfügbaren Wallboxleistung berücksichtigen.
- [ ] Gewünschten Umgang mit Hausakkuenergie für das Auto festhalten. Ein
      niedriger Tibber-Preis beweist keine reine Netzversorgung der Wallbox.

**Abnahme:** Der spätere Regler hat ein bestätigtes Leistungsbudget und
verspricht keine Energiequelle, die die Installation nicht gewährleisten kann.

## 4. Dauerhaften Wallbox-Regler entwickeln

- [ ] Einen eigenen Ausführungspfad für freigegebene Planintervalle bauen;
      den Kurztest weiterhin als getrenntes Werkzeug erhalten.
- [ ] Geplanten Start, Sollstrom und Stopp ausführen und durch Wallboxstatus,
      Strom und Leistung bestätigen. Zielerreichung, Abstecken und Slotende
      beenden die Ladung.
- [ ] Exklusiven Steuerbesitz herstellen: Wallbox manuell, Autostart aus und
      konkurrierende Wallbox-/Fahrzeugzeitpläne berücksichtigen.
- [ ] Manuelle Stopps respektieren und ein sofortiges automatisches
      Wiederanlaufen derselben Sitzung verhindern.
- [ ] Verbindungsverlust, veraltete Daten, Zeitänderung, Neustart und offene
      Schreibvorgänge eindeutig behandeln. Keine blinde Fortsetzung.
- [ ] Neue Live-Sitzungen sauber abgrenzen; alte unvollständige Energiehistorie
      weder löschen noch als null annehmen.

**Abnahme:** Lokale Simulationen belegen geplante Starts und Stopps sowie
Fehlerreaktionen. Das bloße Verlängern des Kurztest-Timers reicht nicht aus.

## 5. Home Assistant für den Betrieb ergänzen

- [ ] Klar getrennt anzeigen: Vorschau, Automatik aus/bereit, wartet, lädt,
      Ziel erreicht und Störung.
- [ ] Einen ausdrücklichen Automatikschalter und einen gut sichtbaren Stopp
      mit Rückmeldung des tatsächlichen Anlagenzustands ergänzen.
- [ ] Geplante und tatsächliche Ladeleistung/Energie gemeinsam darstellen;
      nächsten Start, Ende, Ziel, Kosten und Begrenzungsgrund anzeigen.
- [ ] SoC-Messzeit, Preisalter, Steckstatus und verständliche Fehler erhalten.
- [ ] Home Assistant bleibt Bedienung und Anzeige; die laufende Regelung
      liegt in Node-RED. HA-Ausfall und fehlende Fleet-Daten benötigen
      definierte, lokal geprüfte Regeln.

**Abnahme:** Es ist jederzeit erkennbar, ob nur gerechnet oder tatsächlich
geladen wird, warum gewartet wird und ob ein Stopp bestätigt ist.

## 6. Gemeinsam abnehmen und stufenweise freigeben

- [ ] Zuerst Softwaretests und Simulationen ohne Anlagenzugriff abschließen.
- [ ] Gemeinsam den kurzen 6-A-Test mit bestätigtem Stopp durchführen.
- [ ] Danach ein längeres begleitetes Ladefenster mit geplantem Start und Ende
      prüfen; anschließend Zieländerung, Abstecken und manuellen Stopp.
- [ ] Wiederanlauf und Ausfälle zunächst simulieren und notwendige
      Anlagenprüfungen separat mit dem Betreiber abstimmen.
- [ ] Vor unbeaufsichtigtem Betrieb eine von Node-RED unabhängige wirksame
      Endbegrenzung für einen Cerbo-/Controller-Ausfall klären und nachweisen.
      Die aktuelle Testdokumentation weist diese noch als offen aus.
- [ ] Mehrere echte Ladesitzungen mit Plan, Istenergie und Zielerreichung
      vergleichen; erst nach bestandener Abnahme Dauerautomatik freigeben.

**Abnahme:** Der Tesla lädt im vorgesehenen Fenster und stoppt nachvollziehbar.
Die bestehenden Leistungsgrenzen bleiben bestehen. Für einen Ausfall des
Controllers ist das weitere Verhalten praktisch geklärt.

## Nächster konkreter Schritt

Mit eingestecktem Tesla eine aktuelle SoC-basierte Vorschau bestätigen.
Parallel kann die dauerhafte Ausführung aus Stufe 2–4 spezifiziert und lokal
entwickelt werden. Eine physische Ladung wird dadurch nicht freigegeben.

## Bezug zum vorhandenen Projekt

- `src/ess-shadow/tesla-fallback.mjs`: vorhandene SoC-/Zeitfenstervorschau.
- `src/ess-shadow/tesla-preview-replan.mjs`: manuell neu angeforderte Vorschau.
- `home-assistant/custom_components/ess_tesla_soc/refresh.py`: Fleet-Abfrage.
- `src/wallbox-test/controller.mjs` und `WALLBOX_TEST.md`: begrenzter Kurztest.
- `SHADOW_RECOVERY.md`: Abgleich der älteren Energiehistorie.
- `docs/superpowers/plans/2026-11-15-dynamic-ess-dashboard.md`: aktuelle
  Aufgabenteilung zwischen Dynamic ESS und Tesla-Vorschau.
