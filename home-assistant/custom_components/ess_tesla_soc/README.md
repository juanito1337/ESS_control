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

Tesla Fleet ruft die Daten standardmäßig etwa alle zehn Minuten ab, während das Fahrzeug wach ist. Bei einem schlafenden Fahrzeug können frische Daten zunächst fehlen. Die Brücke verwendet ausschließlich vorhandene Daten. Sie sendet keine Aufweck- oder Ladebefehle. Die Ladeplanung prüft zusätzlich den Steckzustand der Victron-Wallbox und die Zuordnung zur beobachteten Ladesitzung.

Das optionale Paket `tesla-soc-bridge.example.yaml` kann bei Bedarf einen aktuellen, selbst abgelesenen Ladestand melden.
