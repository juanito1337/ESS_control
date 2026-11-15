# Beaufsichtigter Wallbox-Test auf dem Cerbo GX

[flows-wallbox-test.json](flows-wallbox-test.json) ist ein eigener Node-RED-Tab für
einen kurzen Test an der Victron EV Charging Station NS. Er wird deaktiviert
importiert und die lokale Schreibfreigabe steht auf `false`. Der Test nutzt den
aktuellen Tibber-Preis und die Tesla-Preisgrenze aus dem laufenden Shadow-Flow.
Die manuelle Freigabe gilt 30 Sekunden. Der Sollstrom im Test beträgt 6 A,
bei drei Phasen typischerweise etwa 4,1 kW. Die Standarddauer beträgt 60 Sekunden.

## Einmalig einrichten

1. Im Node-RED-Editor `flows-wallbox-test.json` als eigenen Tab importieren.
   Nur eine Instanz des Test-Tabs aktivieren, da sie dieselben Journaldateien
   nutzen. Die lokale Schreibfreigabe während der Einrichtung auf `false` lassen.
2. In den sieben Wallbox-Eingängen und den beiden Ausgängen denselben lokalen
   EV-Charger-Dienst wählen. Die Messgrößen vor dem Deploy anhand der Tabelle
   prüfen. Die Felder für Initialwerte der Ausgänge leer lassen.
   Für den Phasenvergleich drei weitere Eingänge am selben EV-Charger-Dienst
   auf `/Ac/L1/Power`, `/Ac/L2/Power` und `/Ac/L3/Power` setzen. Bietet die
   Station diese Messgrößen nicht an, die drei Eingänge im Editor deaktivieren.

   | Knoten | Victron-Messgröße |
   | --- | --- |
   | Modus | `/Mode` |
   | Start/Stopp, Eingang und Ausgang | `/StartStop` |
   | Status | `/Status` |
   | Sollstrom, Eingang und Ausgang | `/SetCurrent` |
   | Maximalstrom | `/MaxCurrent` |
   | Iststrom | `/Current` |
   | Wallbox-Leistung | `/Ac/Power` |

3. Für **Netzleistung** und **Netzstrom L1/L2/L3** denselben physischen Netzzähler
   am Netzanschluss auswählen. Er muss `/Ac/Power` und `/Ac/L1/Current` bis
   `/Ac/L3/Current` als gemessene Werte liefern. Positive Leistung muss Bezug
   anzeigen. Für die beiden Akku-Eingänge `Venus system → Battery State of
   Charge (%)` und `Venus settings → Minimum Discharge SOC (%)` auswählen.
4. Im MQTT-Eingang den lokalen Broker mit einem Benutzer konfigurieren, der
   `ess_control/cerbo/status` abonnieren darf. Das Topic ist vorgegeben. Der
   vorhandene Shadow-Flow liefert Preis, Gültigkeit und Tesla-Preisgrenze. Nur
   der Shadow soll Veröffentlichungsrechte für dieses Topic haben.
   Bei einem gerundeten Preis direkt an der Grenze bleibt der Test gesperrt.
5. Im Block **LOKAL · Grenzen und Teststeuerung** `phaseLimitsA` mit den bestätigten
   Grenzen für L1/L2/L3 in Ampere füllen. `gridLimitW` steht auf `20000`.
   `durationSeconds` darf zwischen 30 und 120 liegen. Tab aktivieren, deployen
   und die ausgewählten Dienste zuerst bei `enabled: false` prüfen.

## Zusammen an der Anlage testen

1. Wallbox auf **Manuell** stellen, Autostart und konkurrierende Wallbox-Zeitpläne
   ausschalten. Das Auto muss angeschlossen sein und der Schalter **Laden
   aktivieren** muss aus sein. Den bisherigen Sollstrom notieren und den
   direkten Stopp in VictronConnect oder am GX bereithalten. Das Victron-Handbuch
   beschreibt die Einstellungen. [Victron EV Charging Station NS](https://www.victronenergy.com/media/pg/EV_Charging_Station_NS/de/setup%2C-configuration---operation.html)
2. Für den begleiteten Test `enabled: true` setzen und deployen. Auf **ARM · Test
   freigeben** klicken. Wenn der Status `ARMED` meldet, innerhalb von 30 Sekunden
   **START · 6 A Test starten** drücken. Der Flow speichert den bisherigen
   Sollstrom und liest das Journal exakt zurück, bevor er die Wallbox anspricht.
   `RUNNING` erscheint nach Rückmeldung von Start, Iststrom und Leistung. Der
   Flow stoppt, wenn innerhalb von 20 Sekunden nach dem Startbefehl keine
   Ladebestätigung eingeht. Diese Wartezeit zählt zur Standarddauer von 60 Sekunden.
3. Den gemeldeten Ladestrom und die Messwerte am Netzzähler beobachten.
   Die geschätzte Leistung der Wallbox dient zur Bestätigung von Ladestart und
   Stillstand. Während der Ladung gelten der Stromabgleich und die Grenzen am
   Netzzähler. Zum Abbruch
   **STOP · Test beenden** klicken. Der Flow fordert den Stopp auch bei Ablauf,
   kurz vor dem Tarifende, bei fehlenden Eingangsdaten oder Grenzverletzung an.
   Bei bestätigtem Stopp
   und wiederhergestelltem Sollstrom meldet er `IDLE`. Im Anschluss `enabled`
   wieder auf `false` setzen und deployen.

Die Dauer ist eine Softwaregrenze. Bei einem Ausfall von Node-RED, Cerbo oder
der Verbindung zur Wallbox kann die Ladung weiterlaufen. In dem Fall direkt
an der Wallbox oder am Fahrzeug stoppen. Für einen Betrieb ohne Aufsicht braucht
die Anlage eine unabhängige Abschaltung.

## Status bei blockiertem Start oder Abbruch

| Anzeige | Bedeutung |
| --- | --- |
| `PRICE_UNAVAILABLE_OR_TOO_HIGH` | Preis fehlt, ist abgelaufen oder liegt über der Tesla-Preisgrenze. Die Preise sind im Shadow-Dashboard sichtbar. |
| `TELEMETRY_UNAVAILABLE` | Mindestens ein benötigter Victron-Messwert fehlt oder wurde zu lange nicht empfangen. Die Palette kann bekannte Werte erneut senden. |
| `GRID_LIMIT` | Die Netzleistung oder eine Phase hat zu wenig Reserve oder überschreitet das konfigurierte Limit. |
| `WALLBOX_TEST_LIMIT` | Der gemeldete Maximalstrom liegt unter dem Sollstrom oder der gemeldete Ladestrom liegt über 6,5 A. |
| `RECOVERY` | Stopp, Wiederherstellung oder Journal ist offen. Die Wallbox direkt prüfen. |

Bei `WALLBOX_TEST_LIMIT` zeigt **Wallbox-Teststatus** im Feld `limit_trip` den
Auslöser, Zeitpunkt, Stromwerte und die zugehörige geschätzte Wallboxleistung.
Die optionalen Wallbox-Eingänge für L1, L2 und L3 liefern zusätzlich Phasenleistungen,
deren Summe und die Differenz `Gesamtleistung − Phasensumme`. Das Alter der
Messwerte wird in Millisekunden mit ausgegeben. Die drei Phasenwerte können
zu unterschiedlichen Zeitpunkten eintreffen. Fehlende oder veraltete Werte
lassen die Summe und Differenz offen und sperren die Testfreigabe nicht.
Spätere Messungen während des Stopps überschreiben diese Werte nicht. Der
Controller-Kontext hält den zuletzt erkannten Grenzverstoß bis zur nächsten
erfolgreichen Freigabe oder bis zum Neustart des Test-Controllers fest.

Nach einem offenen Journal sendet der Tab beim Boot keine Hardwarebefehle.
Die beiden Journaldateien `/data/home/nodered/.node-red/ess-wallbox-test-a.json`
und `ess-wallbox-test-b.json` aufbewahren. Der Debug-Knoten **Wallbox-Teststatus**
zeigt bei lesbarem Journal den ursprünglichen Sollstrom als `baseline_current_a`.
Nach tatsächlichem manuellem Stopp und Wiederherstellung dieses Sollstroms ist **ACK · nach manuellem
Abgleich** der lokale Bestätigungsschritt. Bei beschädigten oder nicht lesbaren
Journaldateien die Ursache klären und bis dahin den Test deaktiviert lassen.
