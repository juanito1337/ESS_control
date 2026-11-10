# ESS Shadow in Home Assistant

Native Anzeige für **Home Assistant 2026.11**, Zeitzone **Europe/Berlin**.
Die Hauptansicht zeigt Überblick, Ladeplanung, 24-h-Istverlauf und Diagnose.
Die Ansicht **Preise & Ladeplan** zeigt veröffentlichte Tibber-Preise
und die dazu passenden Ladeempfehlungen für heute und morgen. Der Hausakku
hat eine eigene Mindest-SoC-Vorschau mit Preisgrenze, Anhebung und Rückkehr
zum eingestellten Mindest-SoC. Die Anzeige verwendet native Home-Assistant-Karten. Shadow schlägt
Ladeintervalle vor und die bestehenden Regler steuern die Anlage.

## Einmalig einrichten – gemeinsam beaufsichtigt

1. HA-Konfiguration sichern. Die **bestehende MQTT-Integration** muss die Topics
   `ess_control/cerbo/status`, `/plan` und `/availability` bereits lesen dürfen.
   Vorhandene `homeassistant:`, `packages:`, `mqtt:` und `recorder:`-Einstellungen
   prüfen und ergänzen, niemals durch diese Anleitung ersetzen oder doppelt
   anlegen. Das Paket enthält nur zusätzliche Sensoren und zwei Recorder-Ausnahmen.
2. [ess-shadow-package.yaml](ess-shadow-package.yaml) als
   **`config/packages/ess_shadow.yaml`** kopieren. `config` meint das Verzeichnis
   mit `configuration.yaml` (oft `/config`). Bei bereits vorhandenem
   `homeassistant: packages: !include_dir_named packages` ist keine neue Zeile
   nötig. Der Dateiname mit Unterstrich ergibt den gültigen Paketnamen
   `ess_shadow`. Bei einer bestehenden Paketzuordnung dort nur ergänzen:

   ```yaml
   # Unter dem bereits vorhandenen homeassistant: / packages: ergänzen:
   ess_shadow: !include packages/ess_shadow.yaml
   ```

   Nur falls noch gar keine Paketstruktur existiert, diese in den bestehenden
   `homeassistant:`-Block aufnehmen (andere Einträge beibehalten):

   ```yaml
   homeassistant:
     packages: !include_dir_named packages
   ```

   Vorhandene MQTT-Sensorlisten und Recorder-Filter behalten. Die Paketmechanik
   führt passende Listen zusammen; bestehende Includes/Filter können dennoch
   die gewünschte Historie begrenzen. Ausschließlich die beiden hinzugefügten
   JSON-Brücken von Recorder ausschließen, keine Domains/Globs oder Include-
   Regeln hinzufügen. Bestehende Ausschlüsse nicht löschen.
3. [custom_templates/ess_shadow.jinja](custom_templates/ess_shadow.jinja) als
   **`config/custom_templates/ess_shadow.jinja`** kopieren. Bestehende Dateien und
   Paketnamen vorher auf Kollisionen prüfen; nicht überschreiben. Bei Umbenennung
   der Makrodatei auch die Importe im Dashboard anpassen. Das gemeinsame
   `snapshot()` ist eine native HA-Vorlage, kein Add-on.
4. **HA-Konfiguration prüfen**, Fehler zuerst beheben, dann HA beaufsichtigt
   neu starten. Damit werden Paket und Makro geladen. Spätere reine Makroänderungen
   mit der nativen Aktion `homeassistant.reload_custom_templates` neu laden;
   die Karten übernehmen sie bei der nächsten Aktualisierung. Diese Wartungsaktion
   gehört nicht ins Dashboard und steuert die Anlage nicht.
5. In HA die **acht tatsächlichen Entity-IDs** prüfen. `default_entity_id` ist nur
   ein Vorschlag für die erste Anlage; Kollisionen oder Umbenennungen können
   andere IDs erzeugen. Nicht mit alten Discovery-Sensoren verwechseln:

   ```text
   sensor.ess_shadow_status          sensor.ess_shadow_plan
   sensor.ess_shadow_process         sensor.ess_shadow_ev_power
   sensor.ess_shadow_session_energy  sensor.ess_shadow_battery_soc
   sensor.ess_shadow_min_soc         sensor.ess_shadow_current_price
   ```

   Abweichende IDs in der kopierten Makrodatei (drei Brücken/Prozess-Zuordnungen),
   im Dashboard (Kartenabhängigkeiten und fünf numerische Historien) und für die
   **zwei** gezielten Recorder-Ausnahmen des Pakets ersetzen. Konfiguration nach
   Anpassungen erneut prüfen. Keine vorhandene Entität zur Freimachung einer ID
   löschen; bei bereits verwendeten Unique-IDs zuerst deren Herkunft klären.
6. Unter Einstellungen → Dashboards ein **neues leeres Dashboard** anlegen;
   bestehenden Namen/Pfad nicht übernehmen. Dessen Raw-Konfigurationseditor öffnen
   und den gesamten Inhalt von [ess-shadow-dashboard.yaml](ess-shadow-dashboard.yaml)
   einfügen. Kein vorhandenes Dashboard ersetzen. Erwartete Werte, IDs, Einheiten,
   Quellenalter und unbekannte Werte gemeinsam prüfen; weiterhin keine Steuerung.

Ältere HA-Versionen sind nicht zugesichert: zuerst Konfiguration und native
Sections-/Makrounterstützung prüfen. Falls `default_entity_id` dort nicht
unterstützt wird, die Konfiguration versionsgerecht anpassen und die tatsächlich
angelegten IDs wie oben zuordnen; keine alten Registry-IDs erraten.

## Anzeige richtig lesen

`CHARGED` bezeichnet Ladeende/nimmt keine Ladung an; es beweist keinen Tesla-SoC
von 100 %. Der Sessionzähler ist keine bestätigte Periodensumme. Unbekannt ist
weder null noch „nicht verbunden“. `SESSION_RESTART_UNCERTAIN` bedeutet fehlende
bestätigte Ladehistorie. Alte Flows ohne `tariff_reason` zeigen „vom Flow noch
nicht geliefert“; daraus folgt kein Zugangsfehler. Neue Tarifdiagnosen werden
angezeigt, ohne dafür einen Flowwechsel vorauszusetzen.

Aktuelle Werte benötigen frischen Status (höchstens 30 s, keine Zukunftszeit).
Telemetrie verlangt zusätzlich Online-Meldung und effektives Quellalter ≤30 s;
der Preis wird unabhängig davon bis ≤600 s ausgewiesen. Quellalter enthält die
seit `observed_at` verstrichene Zeit. MQTT-Sensorablauf misst nur Empfangszeit;
Historien zeichnen empfangene Werte auf. Planmengen/Kosten erscheinen erst bei
passendem Status, frischen Quellen und nicht abgelaufenem Plan; Teilpläne zeigen
die Fehlmenge. Der Vergleich verlangt dieselbe `plan_id` auf Status und
Plan. Beim Wechsel kann HA kurz auf die passende Meldung warten. Aktualisierung meist mit
dem 10-s-Status; die Oberfläche ist kein präziser Timer oder Steuerungsschutz.

In **Preise & Ladeplan** stehen das laufende und die kommenden veröffentlichten
Zeitfenster mit Berliner Uhrzeit und Gesamtpreis in EUR/kWh. Markierte
Ladeempfehlungen zeigen die tatsächliche Überschneidung von Preis- und
Planintervall sowie die geplante Leistung. Die Liste verwendet das
Tibber-Raster von 15 oder 60 Minuten. Sobald Tibber die Preise für morgen
liefert, kommen sie bei einer der regulären Abfragen hinzu. Der aktuelle
Preis steht weiter im Überblick. Die Preisliste ist auch bei abgestecktem
Auto oder ungültigem Ladeplan sichtbar, solange der Status frische
Preisdaten enthält.

Verläufe beginnen mit der Einrichtung und hängen von bestehenden Recorder-
Filtern und Aufbewahrung ab. Ein gesperrter leerer Plan belegt keinen
fehlenden Ladebedarf.

## Bestehendes Dashboard für den Preisvergleich aktualisieren

1. Für die Preisliste braucht der Cerbo einen Shadow-Stand, der auf
   `ess_control/cerbo/status` die Felder `price_horizon` und `plan_id` liefert. Das
   [Shadow-Artefakt](../flows-ess-shadow.json) enthält diese Erweiterung.
   Die vorhandene Shadow-Instanz vor einer beaufsichtigten Aktualisierung
   privat sichern und den installierten Graphen vor dem Deploy abgleichen.
   Die vorhandenen Victron-Eingänge, der Tibber-HTTP-Node und die MQTT-Nodes
   mit ihrer lokalen Konfiguration sind beim Abgleich zu erhalten. Siehe
   [Shadow-Anleitung](../ESS_SHADOW.md#4-nur-das-shadow-artefakt-importieren-und-alle-eingänge-wählen).
   Das [Paket](../docs/ESS-SHADOW-PAKET.md) enthält die Reihenfolge und die
   optionale Offline-Übernahme der Victron-Dienstzuordnungen.
2. Die aktualisierte [Makrodatei](custom_templates/ess_shadow.jinja) nach
   `/config/custom_templates/ess_shadow.jinja` kopieren und mit
   `homeassistant.reload_custom_templates` laden. Das bestehende MQTT-Paket
   und die Entity-IDs gelten weiter.
3. Im Raw-Konfigurationseditor des ESS-Shadow-Dashboards die Ansicht
   `ess-shadow-preise` aus dem [Dashboard-YAML](ess-shadow-dashboard.yaml)
   unter `views` ergänzen. Bei einem unveränderten Dashboard kann das ganze
   Dashboard-YAML übernommen werden.

## Prüfung und Entfernen

Lokal geprüft werden das ausgelieferte YAML und seine echten Markdown-/Makro-
Vorlagen mit einem begrenzten Python/Jinja-Modell. **Installierte HA-Abnahme,
Registry-/Recorder-Zusammenführung, MQTT-Laufzeit und native Oberfläche wurden
nicht geprüft.** Lokal: `python3 -m unittest discover -s home-assistant/tests -v`
(ab Repositorywurzel; Testpakete siehe `requirements-test.txt`).

Prüfstand vom **07.11.2026**, integrierter Stand `8b59055`: **28 Python-Prüfungen**
für das Dashboard/Paket und **705 bestehende Node-Prüfungen** bestanden; beide
abschließenden Läufe mit Exit 0. Die unabhängige Gesamtbranch-Prüfung meldete
keine kritischen, wichtigen oder kleinen Befunde. Alle drei Flow-Dateien,
Builder und Steuerungsmodule sind gegenüber dem Stand vor dem Dashboard byte-
bzw. inhaltsgleich geblieben. Diese Nachweise ersetzen die oben offene
installierte HA-Abnahme nicht. Die Python-Testpakete werden nur zur lokalen
Entwicklungsprüfung benötigt, nicht zur Einrichtung in Home Assistant.

Zum Entfernen nur das hinzugefügte Dashboard, die eigene Paketdatei/-Einbindung,
die eigene Makrodatei und die beiden hinzugefügten Recorder-Ausnahmen entfernen;
Konfiguration prüfen und beaufsichtigt neu starten. Bestehende Dashboards,
MQTT-Integration, Recorder-Regeln, Discovery-Entitäten und Node-RED beibehalten.

Offizielle Grundlagen: [Pakete](https://www.home-assistant.io/docs/configuration/packages/),
[MQTT-Sensoren](https://www.home-assistant.io/integrations/sensor.mqtt/),
[native Makros und Reload](https://www.home-assistant.io/docs/templating/custom-templates/),
[Markdown-Abhängigkeiten](https://www.home-assistant.io/dashboards/markdown/),
[Sections](https://www.home-assistant.io/dashboards/sections/),
[Istverlauf](https://www.home-assistant.io/dashboards/history-graph/),
[Recorder-Filter](https://www.home-assistant.io/integrations/recorder/).
