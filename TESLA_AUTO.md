# Tesla-Ladeautomatik

Der separate Node-RED-Tab plant und steuert die Victron-Wallbox nach
Tesla-Ziel-Ladestand, Zeitfenster und Tibber-Tarif. Dynamic ESS bleibt allein
für den Hausakku zuständig. Je nach Anlagenaufbau kann Energie aus dem
Hausakku zur Wallbox fließen. **Auslieferung deaktiviert. Inbetriebnahme und
alle Anlagentests gemeinsam durchführen.**

## Einrichten

1. Node-RED-Flows, Home-Assistant-Konfiguration und die Broker-Rechte sichern.
   Den passenden Shadow-Flow übernehmen, damit er den aktuellen, echten
   Fleet-Ladestand und die Planungsdaten an den Automatik-Tab übergibt.
   `flows-tesla-auto.json` einmal als separaten, deaktivierten Tab importieren.
   Im Funktionsknoten **LOKAL · Grenzen und Freigaben** stehen die lokalen Freigaben
   `enabled`, `commissioningConfirmed`,
   `independentStopConfirmed` und `testControllerDisabled` auf `false`.
2. Die Wallbox-Ein- und Ausgänge demselben EV-Charger-Dienst zuordnen.
   Benötigt werden manuelle Betriebsart, Start/Stopp, Status, Soll- und
   Maximalstrom, Iststrom, Leistung und der kumulierte Sitzungsenergiezähler.
   Die Ausgangsknoten für `/SetCurrent` und `/StartStop` haben leere Initialwerte.
   Netzleistung und L1/L2/L3-Strom demselben physischen Netzzähler zuordnen und
   die Vorzeichen prüfen. Positiv bedeutet Netzbezug. Zähler, Phasen,
   Kabel und Wallboxgrenzen an der Anlage bestätigen.
3. Broker in beiden Automatik-MQTT-Knoten auswählen. Node-RED benötigt MQTT 5
   mit **Retain as published** und **Retain handling 2** am Befehlseingang.
   Cerbo und HA müssen eine synchronisierte Uhr haben.

   | MQTT-Thema | Veröffentlichungsrecht | Leserecht |
   | --- | --- | --- |
   | `ess_control/cerbo/tesla_auto/command` | Home Assistant | Automatik-Tab auf dem Cerbo |
   | `ess_control/cerbo/tesla_auto/status` | Automatik-Tab auf dem Cerbo | Home Assistant |

   Beide Nachrichtenarten verwenden QoS 1 und `retain: false`. Die bestehenden
   MQTT-Rechte für Shadow, Vorschau und Einstellungen separat erhalten.
4. Optional in Home Assistant 2026.11 `tesla-auto-package.yaml` als
   `packages/tesla_auto.yaml` und `custom_templates/tesla_auto.jinja` in
   `custom_templates/` ablegen. Die Pfade sind relativ zum Verzeichnis mit
   `configuration.yaml`. Bei einer expliziten Paketliste darunter
   `tesla_auto: !include packages/tesla_auto.yaml` ergänzen. Bei
   `!include_dir_named packages` genügt die Datei im Paketverzeichnis.
   Konfiguration prüfen und HA neu starten. Das YAML aus
   `tesla-auto-cards.yaml` als eigene manuelle Dashboard-Karte hinzufügen.
   Ein HA-Administratorkonto bedient die MQTT-Schreibaktionen.

## Bedienung

**Vorschau ab jetzt neu planen** berechnet ein Vorschaufenster. **Automatik
freigeben** fordert die Ausführung an. Der Schalter zeigt die vom Controller
bestätigte Freigabe. **Automatik stoppen** fordert Stopp und Entzug der Freigabe
an. Maßgeblich ist die Wallbox-Rückmeldung **Stopp bestätigt**. Bei fehlenden
Controller-Meldungen wird der Status nach 25 Sekunden unverfügbar. Die
Stopp-Taste kann weiterhin eine Anforderung senden. Bei fehlender Bestätigung
oder einer für den Stopp gestörten Verbindung die Wallbox direkt stoppen und den
Stillstand vor Ort prüfen.

Ein neuer Ladezeitraum beginnt beim Einstecken mit aktiver Freigabe oder
bei ausdrücklicher Freigabe im bereits eingesteckten Zustand. Der Wunschpreis
wird bevorzugt. Reicht die günstige Zeit nicht aus, verwendet der Plan die
günstigsten verbleibenden Intervalle im Ladefenster und zeigt Abschnitte über
dem Wunschpreis. Der Tarif muss das ganze Zeitfenster abdecken. Die Karte zeigt
den gemessenen Fleet-Ladestand mit Originalzeit, die Schätzung aus
Wallboxenergie, Plan- und Istwerte, die verbleibende Planlücke sowie Tarif
und erwartete Kosten der noch geplanten Ladung.

Die Karte listet die geplanten Ladeabschnitte mit Zeit, Energie, Preis,
Kosten und gegebenenfalls der Energie über Wunschpreis. Bei anhaltend
bestätigter Ladung ohne plausiblen Zählerfortschritt stoppt die Automatik.
Der Ladestand wird weiterhin ausschließlich aus Fleet und Zählerstand bestimmt.

Ein manueller Stopp oder ein externer Eingriff in Modus oder Sollstrom beendet
den automatischen Wiederanlauf für den laufenden Vorgang. Wallbox und Grund
prüfen, bevor erneut freigegeben wird. Nach einem Neustart bleibt die
Automatik aus. Bei offenem Journal die Wallbox direkt stoppen, den ursprünglichen
Sollstrom aus `baseline_current_a` manuell wiederherstellen und beides an der
Anlage prüfen. Erst danach **ACK · nach bestätigtem manuellem Stopp und
Sollstrom-Abgleich** im Node-RED-Editor auslösen. Die
Journaldateien `ess-tesla-auto-a.json` und `ess-tesla-auto-b.json` unter
`/data/home/nodered/.node-red/` aufbewahren.

Ein E/A-Fehler im Leerlauf schaltet die Freigabe aus. Bei nachweislich
leerem Journal, wiederhergestellter Verbindung und vollständig erneuerten
Messwerten den Stillstand direkt prüfen und den lokalen ACK auslösen. Danach
ist eine neue Freigabe in HA möglich. Ein ungeklärter Schreibvorgang oder
ein beschädigtes Journal bleibt für die manuelle Prüfung gesperrt.

## Gemeinsam in Betrieb nehmen

1. Das unabhängige Abschalten für einen Ausfall von Node-RED, Cerbo oder
   Wallbox-Verbindung vor Ort nachweisen. Ein Software-Stopp hängt von
   diesen Komponenten ab. Wenn der Nachweis aussteht, bleibt
   `independentStopConfirmed` auf `false`.
2. Wallbox auf **Manuell** stellen, Autostart und konkurrierende Zeitpläne
   abschalten. Einen kurzen beaufsichtigten 6-A-Test nach `WALLBOX_TEST.md`
   mit tatsächlicher Stopp- und Sollstrombestätigung durchführen. Danach
   den Kurztest-Tab deaktivieren und dessen Schreibfreigabe ausschalten.
3. Für die Automatik gilt der konservative Standard **12 kW Netzbezug** und
   eine Obergrenze von **14 kW**. Den älteren Wert von 20 kW aus dem Kurztest
   für die Automatik verwerfen. Bestätigte Grenzen für L1/L2/L3 in
   `phaseLimitsA` hinterlegen. Die Automatik begrenzt die dreiphasige
   Wallbox auf höchstens 16 A, 11 kW und den gemeldeten Maximalstrom.
4. Nach Zuordnung der Dienste und des Brokers den Automatik-Tab gemeinsam
   mit allen vier lokalen Freigaben auf `false` aktivieren. In HA die
   Sperrgründe, den Steckstatus und die aktuelle Wallboxleistung prüfen.
   Erst nach gemeinsamen Prüfungen die vier lokalen Freigaben setzen und die
   Automatik in HA ausdrücklich freigeben. Tesla anschließen,
   Steckstatus und einen frischen Fleet-Messwert prüfen und Ziel in HA und
   Fahrzeug abgleichen. Danach ein beaufsichtigtes Ladefenster mit
   geplantem Start, Istleistung, Energie und bestätigtem Stopp prüfen.
   Zieländerung, manuelle Unterbrechung, Abstecken und Wiederherstellung
   einzeln abgleichen. Dauerbetrieb erst nach gemeinsamer Abnahme freigeben.

## Zurückrollen

Automatik stoppen, bestätigten Stillstand und wiederhergestellten Sollstrom
prüfen. Bei unbekanntem Status zuerst den Stopp direkt an der Anlage ausführen.
Anschließend lokale Freigabe zurücknehmen und Automatik-Tab deaktivieren.
Die optionale Dashboard-Karte, das Paket samt eventuell eigenem Include und
die Vorlage `custom_templates/tesla_auto.jinja` entfernen. HA-Konfiguration
prüfen und neu starten, danach die beiden zusätzlichen Broker-Rechte
entfernen. Ein offenes Journal für die manuelle Wiederherstellung aufbewahren.
