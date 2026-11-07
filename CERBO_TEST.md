# Beaufsichtigter Cerbo-GX-Test

Diese Anleitung gehört zu [flows-cerbo-test.json](flows-cerbo-test.json).
Sie beschreibt einen begrenzten Versuch mit dem ESS-Mindest-SoC. **Es wurde
kein Hardware- oder Anlagentest durchgeführt.** Softwaretests ersetzen die
Prüfung am eigenen Cerbo nicht. Den Test nur vor Ort beziehungsweise mit
zuverlässigem Zugriff auf die Cerbo-Oberfläche und unter ständiger Beobachtung
durchführen.

Zuerst die aktuelle [Übergabe vom 07.11.2026](TEST_RUN_2026-11-07.md) und den
passiven Shadow-Test verwenden. Der hier beschriebene Schreibtest ist eine
separate, anschließend bewusst zu entscheidende Stufe. Die vom Betreiber am
07.11.2026 beobachtete passive Verbindung des alten Shadow-Stands ist keine
Hardwareabnahme dieses Testflows oder Installation des neuen lokalen Builds.

## Voraussetzungen

- Cerbo GX mit Venus OS Large, aktiviertem Node-RED und verfügbarer
  Victron-Palette. Es werden nur Core- und Victron-Nodes benötigt; keine
  Community-Pakete installieren. Einrichtung und Zugang beschreibt das
  [offizielle Venus-OS-Large-Handbuch](https://www.victronenergy.com/live/venus-os:large).
- Funktionierendes ESS, plausible Batterie-SoC-Anzeige, bekannte normale
  ESS-Einstellungen und erreichbare Cerbo-/Remote-Console-Oberfläche.
- Genügend freier Speicher unter `/data`, korrekte Cerbo-Uhrzeit und für
  Tibber ausgehender HTTPS-Zugriff.
- Während des gesamten Tests darf **kein anderer Flow, externer Regler,
  Zeitplan oder Benutzer den Mindest-SoC schreiben**. Dazu gehören auch Flows
  auf dem separaten Rechner und der alte `flows.json`. Konkurrierende
  Schreiber vorab kontrolliert anhalten; die normale ESS-Regelung bleibt aktiv.

Der einzige erlaubte ESS-Ausgang dieses Testflows ist
`/Settings/CGwacs/BatteryLife/MinimumSocLimit`. Der Flow verändert weder
BatteryLife-/ESS-Zustand noch Netzleistungssollwert, Betriebsmodus oder
Ladestromgrenzen. Eine Anhebung des Mindest-SoC garantiert **kein Netzladen**;
entscheidend sind die vorhandene ESS-Konfiguration und die tatsächlichen
Anlagenbedingungen.

## 1. Backup und Rückweg vorbereiten

1. Im Node-RED-Menü **Export → all flows** wählen und alle vorhandenen Flows
   als privates Backup speichern. Nicht nur den aktuellen Tab exportieren.
2. Auch die Node-RED-Einstellungen und Zugangsdaten sichern: Ein Flow-Export
   enthält nicht die vollständige Konfiguration. Bei vorhandenem Dateizugriff
   das Benutzerverzeichnis `/data/home/nodered/.node-red/` einschließlich
   `settings.js`, versteckter `.config.*.json` und vorhandener Credential-Dateien
   privat sichern. Backup-Verfahren und Verzeichnis im
   [Victron-Handbuch, Abschnitt 5.5](https://www.victronenergy.com/live/venus-os:large#back-up_and_restore)
   beachten. Ohne gesicherte Einstellungen und geklärten Rückweg keinen Live-Test
   beginnen.
3. Aktuelle ESS-Einstellungen und den **normalen Mindest-SoC** in der
   Cerbo-Oberfläche notieren beziehungsweise fotografieren. Auch Datum,
   Batterie-SoC und aktive Regler festhalten. Den Menüpunkt zum manuellen
   Ändern dieses Mindest-SoC schon jetzt finden; die genaue Menüführung hängt
   von der installierten Oberfläche ab.
4. Bereits vorhandene Journaldateien
   `/data/home/nodered/.node-red/ess-cerbo-test-state-a.json` und `-b.json`
   privat mit sichern.
   Nicht löschen oder bearbeiten, um eine Sperre zu umgehen. Bei einer
   früheren offenen Session zuerst deren Wiederherstellung klären.

Backups können Tokens und andere Zugangsdaten enthalten. Sie gehören weder
ins Repository noch in öffentliche Fehlerberichte.

## 2. Import und Auswahl der drei lokalen Victron-Services

1. Den Node-RED-Editor über `https://<GX-IP>:1881/` im lokalen Netz öffnen;
   `<GX-IP>` durch die tatsächliche Cerbo-Adresse ersetzen. Einen lokalen
   Zertifikatshinweis nur für das bekannte eigene GX-Gerät bestätigen.
2. [flows-cerbo-test.json](flows-cerbo-test.json) über **Import** als eigenen
   Flow importieren. Der Tab heißt `Cerbo ESS bounded test (PASSIVE)`.
   Nur eine Instanz des Testflows verwenden. Nicht zusätzlich den alten
   `flows.json` aktivieren. **Nicht die gesamte Runtime-Datei `flows.json`
   überschreiben.** Bereits konfigurierte Tabs, Credentials und deaktivierte
   Zustände erhalten. Bei einem vorhandenen Testtab zuerst Backup und offene
   Session klären; nicht durch einen frischen zweiten Import ersetzen.
3. Den Function-Node `LOCAL CONFIG — edit secrets only here` öffnen. Oben im
   Objekt `local` bleibt `ALLOW_LIVE_WRITES: false`
   (`ALLOW_LIVE_WRITES=false`). Der Standard `STATE_FILE_PREFIX` bleibt unter
   `/data/home/nodered/.node-red/`; die Wurzel `/data/` ist für den
   unprivilegierten Node-RED-Benutzer auf aktuellem Venus OS nicht der passende
   Schreibort. Noch keinen ARM-Inject betätigen.
4. **Alle drei** folgenden Victron-Nodes öffnen und den passenden lokalen
   Service auswählen. Die Service-Felder sind absichtlich leer:

   | Node-Name | Auswahl und zu prüfender Pfad |
   | --- | --- |
   | `SELECT SERVICE: Battery SoC` | Lokaler System-Service, Batterie-SoC `/Dc/Battery/Soc` |
   | `SELECT SERVICE: Minimum SoC` | Lokaler ESS-Service, `/Settings/CGwacs/BatteryLife/MinimumSocLimit` |
   | `SELECT SERVICE: Minimum SoC ONLY` | Derselbe ESS-Service und exakt derselbe Mindest-SoC-Pfad als Ausgang |

   Im Ausgang **keinen Initial Value/Startwert setzen**. Nach der Auswahl
   den Pfad nochmals prüfen. Die Felder der Palette erläutert die
   [offizielle Victron-Node-Anleitung](https://github.com/victronenergy/node-red-contrib-victron/blob/master/docs/USER_GUIDE.md).
   Bei fehlenden Nodes, Services oder Messwerten hier abbrechen.
5. **Deploy startet die Flows** einschließlich Start- und Zeit-Injects;
   Import und anschließend Deploy sind kein ausgeschalteter Entwurf. Vor
   Deploy alle aktiven Flows prüfen. Mit unveränderten Defaults und ohne
   offene Session schreibt der neue Testflow keine ESS-Einstellung.

**Ausnahme für Wiederherstellung:** Beim Start liest der Flow sein Journal.
Eine gültige frühere Session mit `restore_pending` kann die Rücksetzung auf
ihre gespeicherte Baseline auslösen, **auch bei `ALLOW_LIVE_WRITES=false` und
ohne erneutes ARM**. Die Live-Sperre verhindert einen neuen Test, beendet aber
nicht die Wiederherstellung einer bereits autorisierten Session. Bei einem
bekannten offenen Test deshalb den Neustart ebenfalls beaufsichtigen.

## 3. Dry-Run und lokale Tibber-Konfiguration

1. Mit Live-Sperre deployen und den Debug-Node
   `Sanitized controller status` beobachten. SoC und Mindest-SoC mit der
   Cerbo-Oberfläche vergleichen. Ohne offene Session ist der normale Zustand
   `DISARMED` mit `NOT_ARMED`. Ohne Token erscheint außerdem
   `TIBBER_TOKEN_MISSING`; es wird dann keine Tibber-Abfrage gesendet.
2. Im oberen `local`-Objekt von `LOCAL CONFIG — edit secrets only here`
   ausschließlich auf dem Cerbo eintragen:

   | Feld | Lokale Einstellung |
   | --- | --- |
   | `TIBBER_TOKEN` | Eigenes Tibber-Token als Zeichenkette |
   | `TIBBER_HOME_ID` | ID des richtigen Haushalts; bei mehreren Haushalten erforderlich |
   | `MAX_PRICE_EUR_PER_KWH` | Bewusste numerische Bruttopreisgrenze in EUR/kWh, kein Cent-Wert |
   | `ALLOW_LIVE_WRITES` | Weiterhin `false` |

   Token und optionale Home-ID sind im Repository leer; die Preisgrenze ist
   `null`. Ohne vollständige gültige Konfiguration bleibt Live-Schreiben
   gesperrt. Keine Zugangsdaten in andere Nodes oder Debug-Nachrichten kopieren.
3. Erneut deployen und die automatische Tibber-Abfrage abwarten; sie erfolgt
   beim Start und alle fünf Minuten. Haushalt anhand der lokal eingetragenen
   ID prüfen, Preis und Zeitraum mit den eigenen Tibber-Daten vergleichen.
   `currentPrice`, `cheapNow`, `nextCheapInterval`, `socAgeMs`, `minSocAgeMs`
   und `priceAgeMs` im Debug auf Plausibilität prüfen. Zeitwerte mit `Ms`
   sind Millisekunden; Intervallgrenzen sind Zeitstempel.
4. Die Defaults erlauben höchstens 60 Sekunden alte SoC-/Mindest-SoC-Daten
   und 600 Sekunden alte Preisabfragen. Nicht aktualisierte, falsche oder
   fehlende Daten erst beheben; Altersgrenzen nicht zum Umgehen einer Sperre
   erhöhen. Bei Speicherfehlern bleibt der Live-Test gesperrt.

**Ein lokal konfiguriertes Token niemals öffentlich exportieren**, committen
oder als Screenshot teilen. Ein späterer Flow-Export enthält den Inhalt des
Function-Nodes einschließlich Token. Vor einer Weitergabe eine separate Kopie
bereinigen und prüfen. Der vorhandene Debug-Ausgang zeigt nur bereinigten
Status; keine zusätzlichen Debug-Nodes an HTTP-Nachrichten anschließen.

## 4. Live-Test bewusst starten

1. Nur fortfahren, wenn der Dry-Run plausibel ist, keine Fehler/offene Session
   bestehen und alle konkurrierenden Mindest-SoC-Schreiber angehalten sind.
   Den normalen Mindest-SoC unmittelbar vor dem Test nochmals notieren.
2. Ziel und Grenzen im `local`-Objekt prüfen: `TEST_TARGET_SOC` ist zunächst
   `60`, `MAX_SOC_INCREASE` höchstens `5`, `LIVE_TEST_MINUTES` höchstens `15`.
   Für den ersten Versuch können kleinere Grenzen gewählt werden. Das Ziel
   wird auf einen ganzzahligen Wert begrenzt:
   `floor(min(TEST_TARGET_SOC, Batterie-SoC beim Teststart + MAX_SOC_INCREASE))`.
   Es muss über dem aktuellen SoC und dem bisherigen Mindest-SoC liegen;
   andernfalls beginnt kein Ladetest.
3. Nur `ALLOW_LIVE_WRITES: true` setzen und deployen. **Live-Freigabe plus
   Deploy allein armt keinen Test.** Ohne pending Recovery bleibt er
   `DISARMED`. Während einer laufenden Session keine Konfiguration oder
   Journalpfade ändern und keinen absichtlichen Neustart durchführen.
4. Den Inject **`LIVE-TEST ARM (manual)`** manuell anklicken. Das ist die
   zweite erforderliche Freigabe. `ARMED` kann mit
   `WAITING_FOR_CHEAP_PRICE` auf ein günstiges Intervall warten, höchstens
   zwölf Stunden. Für diesen beaufsichtigten Versuch möglichst erst starten,
   wenn `cheapNow` plausibel wahr ist. Bei Wartezeit ohne durchgehende
   Beaufsichtigung sofort disarmen.
5. Bei erfüllten Bedingungen wird zuerst die Baseline mit Ziel und Deadline
   im Journal gespeichert und durch korreliertes Rücklesen geprüft. Erst danach darf der
   Ausgang den temporären Mindest-SoC setzen. `CHARGING_TEST` /
   `TEST_RUNNING`, `baselineMinSoc`, `targetSoc` und `deadlineMs` beobachten.

Die **höchstens fünf zusätzlichen SoC-Prozentpunkte** beziehen sich auf den
Batterie-SoC beim Teststart, nicht auf die Differenz zur alten
Mindest-SoC-Einstellung. Ein alter Mindest-SoC von beispielsweise 20 kann
deshalb temporär deutlich stärker angehoben werden. Die Session ist auf
**höchstens 15 Minuten** begrenzt; danach wird Wiederherstellung angefordert.
Bei Kommunikations-, Speicher- oder Gerätefehlern kann die physische
Rücksetzung ausbleiben. Die Zeitgrenze ersetzt daher keine Beobachtung.

## 5. Beobachtung, automatischer Restore und DISARM / RESTORE

Während des Tests Debug **und tatsächliches ESS-Verhalten** in der
Cerbo-Oberfläche beobachten: Mindest-SoC, Batterie-SoC, Batterieleistung,
Netzbezug und Alarme. Ein Debug-Zustand allein ist kein Beleg für Laden oder
eine erfolgreiche Rücksetzung. Bleibt Netzladen aus, keine weiteren
ESS-Einstellungen zum Erzwingen ändern; den Versuch beenden und auswerten.

Zielerreichung, Deadline, ungünstiger/zu hoher Preis, veraltete Daten sowie
erkannte Fehler lösen eine Wiederherstellung aus. Zum manuellen Abbruch den
Inject **`DISARM / restore baseline`** anklicken; dies ist die Aktion
**DISARM / RESTORE**. In `ARMED` beendet sie das Warten, nach einem Test fordert
sie die Baseline-Rücksetzung an.

`RESTORING` ist noch keine Erfolgsbestätigung. Erst eine neue passende
Mindest-SoC-Rücklesung und das bestätigte abgeschlossene Journal beenden die
Session. Den notierten Baseline-Wert auch in der Cerbo-Oberfläche bestätigen.
Bei fehlender Bestätigung sind höchstens vier Restore-Schreibversuche
vorgesehen, mit begrenztem Abstand; es gibt keine endlose Wiederholung.

Nach ausgegebenem Ziel reicht eine Baseline-Meldung allein nicht: Sie kann eine
verzögert eintreffende Zielanwendung nicht ausschließen. Die offene Verpflichtung
bleibt bestehen, bis Zielbeobachtung, nachfolgender Restore und neue Baseline-
Rücklesung bestätigt sind. Auch ein Neustart mit offenem Journal bleibt ungewiss;
eine Baseline-Meldung löscht ihn nicht. Nur ein vor jeder Zielausgabe abgebrochener
Versuch kann mit unveränderter Baseline abschließen. Ein beschädigter Geschwister-
Slot sperrt neue Tests auch dann, wenn der andere Slot abgeschlossen aussieht.
Dateien erhalten und den manuellen Rückweg klären. **`FAULT` oder `DISARMED`
allein belegen keine physische Rücksetzung**; dafür den tatsächlichen Wert prüfen.

| Status/Grund | Vorgehen |
| --- | --- |
| `LIVE_NOT_AUTHORIZED`, `SOC_UNAVAILABLE`, `MIN_SOC_UNAVAILABLE`, `PRICE_UNAVAILABLE` | Keine neue Freigabe erzwingen; Konfiguration bzw. Aktualität und Services prüfen. |
| `RECOVERY_REQUIRED`, `RESTORING`, `RECOVERY_RETRY_WAIT` | Offene Session zuerst wiederherstellen und Rücklesung beobachten. |
| `JOURNAL_UNAVAILABLE`, `MANUAL_RECOVERY_JOURNAL_UNAVAILABLE`, `RESTORE_RETRIES_EXHAUSTED` | Live-Test beenden; falls Baseline nicht bestätigt ist, manuellen Rückweg verwenden. |
| `EXTERNAL_MIN_SOC_CONFLICT` oder sonstiges `FAULT` | Keine weiteren ARM-Versuche; konkurrierende Änderung bzw. Fehler klären und Mindest-SoC manuell prüfen. |

## 6. Manueller Rückweg und Abschluss

1. Bei Abweichung zuerst `DISARM / restore baseline` auslösen und Debug sowie
   Cerbo-Mindest-SoC prüfen. Bei fehlender Rücklesung, `FAULT` oder ausbleibender
   Rücksetzung nicht auf weitere Automatik vertrauen.
2. Vor der manuellen Korrektur den Testflow-Tab in Node-RED deaktivieren und
   deployen, damit keine Schreibaktion mit der Handbedienung konkurriert.
   Das beendet auch automatische Restore-Versuche. Andere konkurrierende
   Schreiber weiterhin angehalten lassen.
3. In der Cerbo-/Remote-Console-Oberfläche die zuvor notierte normale
   **ESS-Mindest-SoC-Einstellung** manuell setzen. Den tatsächlich angezeigten
   Wert und das Anlagenverhalten kontrollieren. Ohne erreichbare Oberfläche
   oder eindeutige Baseline den Test nicht fortsetzen und den Rückweg vor Ort
   klären.
4. Journaldateien erhalten. Ein offenes Journal darf beim späteren Aktivieren
   wieder die gespeicherte Baseline restaurieren. Den Testflow bis zur Klärung
   deaktiviert lassen; Dateien oder `STATE_FILE_PREFIX` nicht verändern, um
   eine neue Session zu ermöglichen.
5. Nach erfolgreicher normaler oder manueller Rücksetzung
   **`ALLOW_LIVE_WRITES: false`** setzen. Beim normalen Abschluss deployen
   und `DISARMED` sowie den korrekten Mindest-SoC bestätigen. Nach einem
   Fehler bleibt der Tab bis zur Klärung deaktiviert. Andere Regler erst
   nach bestätigtem Ende kontrolliert wieder starten.
6. Start-/Endzeit, SoC, Baseline, Ziel, Preis, tatsächliche Ladeleistung,
   Statusgründe und Rücksetzung privat protokollieren. Öffentlich nur
   bereinigte Daten teilen.

## Grenzen und Softwareprüfung

Dies ist ein beaufsichtigter Testflow, keine freigegebene automatische
Ladeoptimierung. Weder eine Tibber-Kontoabfrage noch ein echter Cerbo-Ausgang
oder eine installierte Node-RED-Laufzeit wurden im Rahmen der Entwicklung
getestet. Die Softwareprüfung umfasst reine Module, generierte Function-Nodes
und den Flow-Graphen mit simulierten Datei-/HTTP-Grenzen.

Das Zwei-Slot-Journal verwendet abwechselnde Dateien mit korrelierter Text-
Rücklesung nach Dateischluss; dies ist kein Nachweis unveränderter Rohbytes oder
stabiler Speicherung. Es behauptet keine `fsync`-Garantie und schützt nicht gegen
beliebige Stromausfall-, Dateisystem- oder Speicherfehler. Ein beschädigtes
oder nicht verfügbares Journal sperrt neue Tests; eine offene Session kann
manuelle Rücksetzung erfordern. Service-Auswahl, installierte Versionen,
Telemetrie und tatsächliches ESS-Verhalten müssen am eigenen Cerbo geprüft
werden.

Die 15-Minuten-Grenze wird nur durch laufende Software abgearbeitet. Es gibt
keine unabhängige Geräteablaufzeit, die bei Prozess-, Kommunikations- oder
Stromausfall sicher zurücksetzt. Quelleinheiten/-semantik, effektive ACLs,
elektrische Grenzen und Runtime-Verhalten sind nicht lokal abgenommen.

Zur lokalen Softwareprüfung mit Node.js ab Version 22:

```sh
npm run verify
sha256sum flows.json flows-cerbo-test.json flows-ess-shadow.json
```

Der Build erzeugt die Importdatei erneut. Der ursprüngliche
[`flows.json`](flows.json) bleibt unverändert.
Die aktuellen SHA-256-Werte stehen in [TEST_RUN_2026-11-07.md](TEST_RUN_2026-11-07.md).
