# Tesla-Ladestand automatisch an den Ladeplan melden

Die Brücke verwendet die vorhandene [Tesla-Fleet-Integration von Home Assistant](https://www.home-assistant.io/integrations/tesla_fleet/). Das WLAN am Ladeplatz kann dem Tesla den Zugang zum Internet erleichtern. Die Fahrzeugdaten kommen über Tesla Fleet.

1. In Home Assistant **Tesla Fleet** einrichten und das Fahrzeug anmelden. Dafür gelten die Voraussetzungen von Tesla Fleet, darunter der öffentliche Schlüssel für die Tesla-Entwickleranwendung und die Berechtigung **Vehicle Information**. Prüfen, dass die Entität **Battery level** des richtigen Fahrzeugs einen Prozentwert zeigt. Ihre Entitäts-ID aus der Entitätsverwaltung kopieren.
2. Den Ordner `home-assistant/custom_components/ess_tesla_soc` nach `/config/custom_components/ess_tesla_soc` kopieren. Die Brücke ist gegen die Struktur von Home Assistant Core **2026.11.1** geprüft. In älteren oder künftigen Core-Versionen kann Tesla Fleet die internen Daten anders bereitstellen.
3. Folgendes auf oberster Ebene in `/config/configuration.yaml` ergänzen und die Beispiel-Entität ersetzen. Home Assistant anschließend neu starten.

   ```yaml
   ess_tesla_soc:
     battery_level_entity: sensor.dein_tesla_battery_level
   ```

4. Nach dem Einstecken über **MQTT → Listen to a topic** auf `ess_control/cerbo/telemetry/tesla_soc` hören. Ein gültiges Paket enthält `schema_version`, `soc` in Prozent, `observed_at` in UTC und `cable_connected: true`.

Die Brücke verwendet **Battery level** zur Fahrzeugzuordnung und liest den nutzbaren Ladestand (`usable_battery_level`) aus demselben Fleet-Datensatz. Ein fehlender nutzbarer Wert wird übersprungen. Die Brücke liest alle 30 Sekunden die von Home Assistant bereits empfangenen Fahrzeugdaten. Sie veröffentlicht nur Daten mit erkanntem Ladekabel und mit einem Tesla-Zeitstempel, der weniger als 15 Minuten alt ist. Bei Wiederholungen bleibt der Fahrzeug-Zeitstempel gleich. So kann Cerbo nach einem Neustart einen noch frischen Messwert wieder empfangen. Ein vorübergehender MQTT-Fehler wird beim nächsten Takt mit einem zu diesem Zeitpunkt frischen Fahrzeugdatensatz erneut versucht.

Tesla Fleet ruft die Daten standardmäßig etwa alle zehn Minuten ab, während das Fahrzeug wach ist. Bei einem schlafenden Fahrzeug können frische Daten zunächst fehlen. Die automatische Weiterleitung verwendet ausschließlich vorhandene Daten und weckt das Fahrzeug nicht auf. Die Ladeplanung prüft zusätzlich den Steckzustand der Victron-Wallbox und die Zuordnung zur beobachteten Ladesitzung.

## Vorschau ausdrücklich ab jetzt neu planen

Der Dashboard-Button **Vorschau ab jetzt neu planen** ruft über das Script
`script.ess_tesla_preview_neu_planen` den Dienst `ess_tesla_soc.refresh_preview`
ohne Eingabefelder auf. Dafür muss auch der aktualisierte ESS-Shadow-Flow auf
dem Cerbo installiert sein. Der Dienst verwendet dasselbe konfigurierte Fahrzeug
und fordert einen neuen Tesla-Messwert an. Ist es eingeschlafen, betätigt er
höchstens einmal dessen native Fleet-Aufweck-Schaltfläche. Fehlt diese Entität
oder ihre vorhandene Berechtigung, das Fahrzeug manuell aufwecken und erneut
versuchen. Der Dienst erweitert keine OAuth-Rechte und prüft keine allgemeinen
Ladebefehls- oder Signierfähigkeiten.

Die gesamte Abfrage dauert höchstens 120 Sekunden; davon bleiben bis zu fünf
Sekunden für eine Fehlermeldung an MQTT reserviert. Wiederholte Fleet-Abfragen
liegen mindestens zehn Sekunden auseinander. Ein zweiter Aufruf während der
Abfrage wird abgewiesen. Nach einem Fleet-Neuladen muss erneut angefordert werden.
Der empfangene nutzbare Ladestand muss einen originalen Tesla-Zeitstempel nach
der Anforderung besitzen. Derselbe Prozentwert mit neuer Messzeit ist gültig;
ein alter Messwert wird niemals auf die aktuelle Uhrzeit gesetzt.

Seit Version 1.1.1 prüft der Dienst den vorhandenen Datensatz des Fahrzeug-
Coordinators vor einer weiteren Fleet-Abfrage erneut. Liegt ein Tesla-Messzeitpunkt
bei der ersten Prüfung geringfügig in der Zukunft, kann der Dienst den Messwert
übernehmen, sobald die lokale Uhr den ursprünglichen Messzeitpunkt erreicht hat.

Der Dienst veröffentlicht zuerst auf `ess_control/cerbo/preview/tesla/replan`
die Anforderung mit `schema_version: 1`, einer zufälligen `request_id` aus 32
kleinen Hex-Zeichen und `requested_at` in UTC mit Millisekunden. Danach folgt
auf `ess_control/cerbo/preview/tesla/soc/response` die Antwort mit derselben ID:
`status: "ok"`, `soc`, `observed_at` und `cable_connected: true`, oder
`status: "error"` mit einem festen `reason`. Beide Nachrichten verwenden
QoS 1 und `retain: false`. Das bisherige passive SoC-Topic bleibt unverändert.

| Fehlercode | Nächster Schritt |
| --- | --- |
| `FLEET_UNAVAILABLE` | Die konfigurierte Battery-level-Entität und die geladene Fleet-Integration prüfen. |
| `FLEET_RATE_LIMITED` | Tesla begrenzt die Abfragen. Die Fleet-Wartezeit abwarten und erst danach erneut anfordern. |
| `WAKE_UNAVAILABLE` | Das Fahrzeug manuell aufwecken oder seine vorhandene Fleet-Aufweck-Entität prüfen. |
| `REFRESH_FAILED` | Fleet-Anmeldung, Fahrzeugverbindung und Home-Assistant-Meldung prüfen. |
| `FRESH_SOC_TIMEOUT` | Auf einen neuen Tesla-Messwert warten und erneut anfordern. |
| `VEHICLE_DISCONNECTED` | Das Ladekabel prüfen; ein frischer Tesla-Datensatz meldet es als abgezogen. |
| `MQTT_UNAVAILABLE` | Die MQTT-Verbindung prüfen. Bei nicht erreichbarem MQTT kann auch die Fehlermeldung den Cerbo nicht erreichen. |

Nur eine korrelierte frische Antwort und ein unabhängig frisch bestätigter
Wallbox-Steckzustand können die Anzeige neu planen. Das physische Einsteckdatum
und die bestehende Ladeautomatik werden nicht zurückgesetzt. Die Brücke sendet
keine Ladebefehle. Ein tatsächlich am Fahrzeug ausgelöster Abruf gehört zu einer
begleiteten Prüfung; die mitgelieferten Tests arbeiten vollständig offline.

Die Aufrufe sind gegen die öffentlichen HA-Methoden
[`DataUpdateCoordinator.async_refresh`](https://github.com/home-assistant/core/blob/2026.11.1/homeassistant/helpers/update_coordinator.py#L396-L399)
und [`button.press` für Fleet Wake](https://github.com/home-assistant/core/blob/2026.11.1/homeassistant/components/tesla_fleet/button.py#L31-L34)
geprüft. Fahrzeugzuordnung und Tesla-Blockzeitstempel benötigen weiterhin die
oben genannte Fleet-Datenstruktur. Auch die Rate-Limit-Erkennung ist auf Core
**2026.11.1** begrenzt: Der Dienst beachtet den internen Fleet-Merker
`_rate_limit_logged`, weil der Coordinator bei HTTP 429 alte Daten als technisch
erfolgreiches Ergebnis zurückgeben kann. Bei gesetztem Merker werden keine
weiteren Abfragen oder Aufweckversuche erzwungen. Der normale Fleet-Abruf darf
die Sperre aufheben. Abweichende Coordinator-Intervalle gegenüber dem normalen
600-Sekunden-Takt werden ebenfalls respektiert; ohne Rate-Limit-Merker meldet
der Dienst dabei konservativ `REFRESH_FAILED`, etwa bei einer Schlafschutzpause.
In Core **2026.10.4** greift bei HTTP 429 die Intervallprüfung, sofern Fleet das
Abfrageintervall ändert. In diesem Fall meldet der Dienst `REFRESH_FAILED`.

Das optionale Paket `tesla-soc-bridge.example.yaml` kann bei Bedarf einen aktuellen, selbst abgelesenen Ladestand melden.
