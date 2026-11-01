# Konservative EVCS-Sitzungs-Zustandsmaschine – Design

**Datum:** 2026-11-01

**Status:** Entwurf zur Freigabe

**Geltungsbereich:** ausschließlich der passive `flows-ess-shadow.json`-Planer

## Ziel und Sicherheitsgrenze

Der Shadow-Flow soll die innerhalb einer Mobilitätsperiode geladene EV-Energie
über Abstecken, erneutes Anstecken und Node-RED-Neustarts hinweg genau einmal
zählen. Unabhängig eintreffende Werte für Verbindungsstatus, Sitzungsenergie und
Sitzungszeit dürfen niemals zu einer erfundenen gemeinsamen Sitzung kombiniert
werden.

Die Entwicklung und Prüfung erfolgt ausschließlich lokal mit simulierten
Nachrichten. Es gibt keinen Zugriff auf Cerbo, Node-RED, MQTT oder die Anlage,
keinen Import und kein Deployment. Der Shadow-Flow bleibt read-only und enthält
weiterhin keine `victron-output-*`-Nodes, keine MQTT-Eingänge und keine
Command-Topics.

## Fehlerursache

Der aktuelle Adapter betrachtet drei seit der letzten Übernahme aktualisierte
Eingänge als zusammengehörigen Datensatz. Die Revisionen beweisen aber nur, dass
Nachrichten eingetroffen sind, nicht, dass Energie und Zeit aus derselben
EVCS-Sitzung stammen.

Beispiel: Die dauerhaft bestätigte alte Sitzung enthält 4 kWh. Nach dem
Wiederverbinden werden zunächst der alte Energiewert 4 kWh und später bereits
die neue Sitzungszeit geliefert. Der aktuelle Code schreibt dadurch 8 kWh als
Gesamtsumme. Der anschließend eintreffende echte neue Energiewert 0,125 kWh
wird dann fälschlich als Zählerrücklauf bewertet und sperrt das Ledger.

## Zustandsmodell

Der Adapter erhält einen von der dauerhaft bestätigten Energiebilanz getrennten
Übergangszustand:

```text
STABLE_CONNECTED
  | beobachtetes Trennen
  v
STABLE_DISCONNECTED
  | beobachtetes Wiederverbinden
  v
RECONNECT_PENDING
  | neue Zeitidentität + unabhängiger Energie-Reset bestätigt
  v
COMMIT_PENDING -> exaktes Datei-Readback -> STABLE_CONNECTED

Jede uneindeutige oder widersprüchliche Beobachtung bleibt in
RECONNECT_PENDING und erzeugt keinen nutzbaren Plan.
```

Verbindungsflanken werden beim Eingang geordnet festgehalten und nicht allein
aus dem zuletzt gespeicherten Status rekonstruiert. Dadurch kann eine schnelle
Folge `getrennt -> verbunden` während eines laufenden Datei-Readbacks nicht
überschrieben werden.

## Bestätigung einer neuen Sitzung

Eine neue Sitzung darf nur übernommen werden, wenn beide voneinander
unabhängigen Beweise vorliegen:

1. **Neue Zeitidentität:** Der aus Messzeitpunkt minus Sitzungsdauer abgeleitete
   Sitzungsbeginn liegt mit der bestehenden Ein-Sekunden-Toleranz nach dem
   beobachteten Trennen und außerhalb der vorherigen Sitzungsidentität.
2. **Energie-Reset:** Seit dem Trennen wurde ein Zählerwert beobachtet, der
   unter der dauerhaft bestätigten alten Sitzungsenergie liegt, oder ein
   Nullwert wurde ausdrücklich beobachtet. Der Wert muss der neuen
   Zeitidentität durch nachfolgende, widerspruchsfreie Energie-/Zeitmessungen
   bestätigt werden.

Die beiden Beweise dürfen in beliebiger Reihenfolge eintreffen. Lokale
Zeitstempel, mehrere identische Wiederholungen oder eine Wartezeit allein sind
kein Beweis. Die dauerhaft bestätigte Summe und ihr alter Zählerstand bleiben
bis zum erfolgreichen Commit unverändert.

Nach der Bestätigung wird genau einmal

```text
neue Gesamtsumme = alte bestätigte Gesamtsumme + erster bestätigter Zählerwert
```

gespeichert. Während des Schreibens eingehende neuere Beobachtungen bleiben im
Übergangszustand erhalten und werden erst nach dem exakt passenden Readback
weiterverarbeitet.

## Uneindeutige Fälle

Ohne eine von der EVCS gelieferte gemeinsame Sitzungs-ID kann der lokale Flow
nicht jeden Fall beweisen. Insbesondere bleibt eine neue Sitzung vorläufig,
wenn ihr erster beobachteter Energiewert bereits gleich oder größer als der alte
Zählerstand ist und zuvor kein Null-/Resetwert gesehen wurde.

In solchen Fällen gilt bewusst:

- bestätigte Bilanz nicht verändern,
- keinen Ladeplan als gültig veröffentlichen,
- festen Grund `SESSION_BOUNDARY_PENDING` anzeigen,
- auf weitere beweiskräftige Messungen oder eine spätere manuelle Klärung warten.

Ein Neustart verwirft nur unbestätigte Momentaufnahmen. Die dauerhaft
gespeicherte Trennung und Energiebilanz bleiben maßgeblich; eine unbestätigte
Sitzung wird nach dem Neustart niemals automatisch hochgestuft.

## Fehlerbehandlung

- Ein möglicher Zählerrücklauf innerhalb einer dauerhaft bestätigten,
  durchgehend verbundenen Sitzung macht den Plan sofort ungültig, wird aber
  erst nach einer zweiten zusammenpassenden Energie-/Zeitbeobachtung dauerhaft
  als `SESSION_ENERGY_REGRESSION` verriegelt.
- Eine neue oder widersprüchliche Verbindungsflanke verwirft den gesamten
  vorläufigen Kandidaten und beginnt die Beweissammlung erneut.
- Timer-Ticks, Datei-Readbacks und unveränderte Cachewerte zählen nicht als
  neue Evidenz.
- Ein fehlerhaftes oder nicht exakt korreliertes Datei-Readback darf weder den
  Übergang bestätigen noch neuere Eingangsdaten löschen.

## Lokale Abnahmekriterien

Die Implementierung erfolgt testgetrieben. Mindestens folgende simulierten
Abläufe müssen abgedeckt werden:

1. Die bekannte Fehlerfolge `alter Wert -> neue Zeit -> neue Energie` schreibt
   niemals 8 kWh und endet exakt bei 4,125 kWh.
2. Alle sechs Reihenfolgen von verbundenem Status, neuer Energie und neuer Zeit
   führen nach ausreichender Evidenz genau einmal zum selben Ergebnis.
3. Aktualisierte alte Energie mit neuer Zeit sowie neue Energie mit
   aktualisierter alter Zeit bleiben vorläufig.
4. Wiederholt frisch gesendete alte Werte dürfen auch nach längerer Zeit keine
   Freigabe erzeugen.
5. Trennen und Wiederverbinden während eines laufenden Readbacks geht nicht
   verloren und erzeugt keine Doppelzählung.
6. Neustarts vor und nach Trennung, Kandidatenbildung, Schreiben und Readback
   verändern eine bestätigte Summe höchstens einmal.
7. Ein echter Rücklauf in derselben verbundenen Sitzung bleibt fail-closed.
8. Ein nicht beweisbarer erster neuer Energiewert oberhalb der alten Basis
   bleibt `SESSION_BOUNDARY_PENDING`.
9. Das generierte `flows-ess-shadow.json` entspricht bytegenau dem Generator,
   enthält weiterhin keine Hardware-Schreibpfade und alle bestehenden Tests
   bleiben erfolgreich.

## Dokumentation

`ESS_SHADOW.md` wird so angepasst, dass „bestätigte neue Sitzung“ nicht mehr
allein mit frisch eingetroffenen Eingängen gleichgesetzt wird. Die Grenzen ohne
Quell-Sitzungs-ID und der fail-closed Zustand werden ausdrücklich beschrieben.

## Nicht Bestandteil dieses Fixes

- keine EVCS- oder ESS-Steuerung,
- keine Änderung von Dynamic ESS,
- kein Cerbo-, MQTT- oder Home-Assistant-Test,
- keine neue Abfrage eines bislang unbekannten EVCS-Pfads,
- keine manuelle Reparatur bereits auf einem Gerät gespeicherter Ledger-Dateien.
