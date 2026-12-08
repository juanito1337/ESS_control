# ESS Shadow in Home Assistant

Native Anzeige und Ladepreis-Einstellungen für **Home Assistant 2026.11**,
Zeitzone **Europe/Berlin**.
Die Hauptansicht zeigt Überblick, Ladeplanung, 24-h-Istverlauf und Diagnose.
**Preise & Ladeplan** stellt den Tesla-Vorschlag, den aktiven Dynamic-ESS-Fahrplan
des Cerbo und die Tibber-Preise auf derselben Berliner Zeitachse dar. Oben stehen
Tesla-Ladestand mit Fleet-Messzeit, Ist-Leistung der Wallbox, Hausakku-SoC,
Mindest-SoC, gemessene Akku- und Netzleistung sowie der aktuelle Preis.
Die Tabellen und Einstellkarten verwenden native Home-Assistant-Karten.
Der optionale Graph ergänzt sie ohne HACS oder zusätzliche Bibliotheken.

## Dynamic ESS im Ladeplan

- **Dynamic ESS** folgt in Auto dem VRM-Fahrplan. Ein steigendes SoC-Ziel zeigt
  Ladebedarf an. Die Quelle der dafür verwendeten Energie hängt von PV und
  Anlagenbetrieb ab.
- Die **Tesla-Vorschau** bevorzugt bei gleichem Tibber-Preis Zeitfenster mit
  gleichbleibendem oder sinkendem Akku-Ziel. Sie beziffert verbleibende
  Überschneidungen als geplante Tesla-Energie in kWh.
- Ein optionaler VRM-Lesezugang liefert den prognostizierten Netzbezug der
  gesamten Anlage. Wenn die Prognose ein Tarifintervall vollständig abdeckt,
  begrenzt ihr höchster Intervallwert das dort für die Tesla-Vorschau verfügbare
  Leistungsbudget. Bei Lücken gilt dort die statische Reserve.
- Die **Hausakku-Vergleichsregel** zeigt alle günstigen Zeitfenster und
  berechnet den modellierten Ladestand bis zum Ziel von 80 %.
  Die tatsächliche Hausakku-Regelung läuft über Dynamic ESS. Die
  Tesla-Vorschau und das Dashboard senden keine Ladebefehle.

## Graph für Tibber und Ladeplanung

1. `www/ess-charge-forecast.js` nach `/config/www/ess-charge-forecast.js`
   kopieren. Zum vorhandenen Dashboard außerdem die aktualisierte Datei
   `custom_templates/ess_shadow.jinja` übernehmen und
   `homeassistant.reload_custom_templates` ausführen.
2. Unter **Einstellungen → Dashboards → Ressourcen** einmal
   `/local/ess-charge-forecast.js?v=1` als **JavaScript-Modul** eintragen.
   Home Assistant benötigt einen Neustart, falls `/config/www` gerade erst
   angelegt wurde. Danach die Browserseite neu laden.
3. **Preise & Ladeplan** öffnen und über **Karte hinzufügen → Manuell** den
   Inhalt von [ess-shadow-chart-card.yaml](ess-shadow-chart-card.yaml)
   einfügen. Für die volle Breite eine zwei Spalten breite Sektion auswählen.

Der Graph zeigt alle veröffentlichten Preise und markiert jedes Fenster
bis zur Hausakku-Preisgrenze. Die Simulation verwendet nur die billigsten
dieser Fenster, bis der fehlende Ladestand aufgeholt ist. Sie rechnet
mit maximaler Leistung innerhalb der ausgewählten Zeit und behandelt
Haushaltsverbrauch, Solarertrag und mögliche Leistungsdrosselung als
außerhalb des Modells. Die Kurve steigt daher nur durch simuliertes Laden.
Die geschätzten Kosten beziehen sich auf die modellierte Netzenergie
einschließlich Ladeverlusten. Fehlen Gerätewerte, bleiben günstige Fenster
sichtbar und die Ladekurve wartet auf ein vollständiges Modell.

Eine bestätigte Preisänderung, ein neuer Hausakku-SoC oder ein aktualisierter
Tibber-Tarif veranlasst den Flow, die Vorschau neu zu berechnen.
[Home Assistant zur Registrierung lokaler Ressourcen](https://contributors.home-assistant.io/frontend/custom-ui/resources/)

## Ladepreisgrenzen einstellen

In **Preise & Ladeplan → Ladepreisgrenzen** stehen die Eingabefelder
**Maximaler Ladepreis Tesla** und **Maximaler Ladepreis Hausakku**.
Die Eingabe erfolgt in **ct/kWh**, beispielsweise `30` für 30 ct/kWh.
Beide Felder erlauben Werte von −100 bis 200 in Schritten von 0,1 ct/kWh.

Eine Eingabe sendet die gewünschte Preisgrenze per MQTT an Node-RED. Das Feld
zeigt den neuen Wert, sobald Node-RED ihn geprüft, gespeichert und bestätigt hat.
Die Bestätigung wird beim Broker gespeichert und nach einem HA-Neustart erneut
zugestellt. Die übernommenen Werte aktualisieren die Ladeempfehlungen. Der
Wallbox-Test benötigt weiterhin seine manuelle Freigabe am Node-RED-Editor.

Für das Update das MQTT-Paket, die Makrodatei und das Dashboard übernehmen.
Nach der Konfigurationsprüfung HA neu starten. Der Cerbo braucht den
zugehörigen Shadow-Stand. Falls die Eingabefelder nicht verfügbar sind, dessen
Verbindung und die MQTT-Rechte prüfen. Die Preis-Eingabe ist auch bei gesperrter
EV-Ladebilanz verfügbar.

## Tesla-Fallback einstellen

Unter **Preise & Ladeplan → Tesla-Fallback einstellen** stehen der Schalter
für die Vorschau, die Zeit ab dem Einstecken (Standard 6 Stunden), der
gewünschte Mindest-SoC (Standard 50 %) und die nutzbare Tesla-Akkukapazität.
Bei `0 kWh` wartet die Vorschau auf die Kapazitätsangabe. Sie benötigt zusätzlich
einen aktuellen Tesla-SoC und einen beobachteten Einsteckzeitpunkt. Der Schalter
ist standardmäßig aus und betrifft ausschließlich die Planungsvorschau.
Der Wunschpreis entspricht der Tesla-Preisgrenze. Falls günstige Intervalle
für das Ladeziel nicht reichen, weist die Vorschau die zusätzlich angesetzten
Intervalle über dem Wunschpreis und die geschätzten Kosten aus. Auch diese
Einstellungen werden erst nach Bestätigung durch Node-RED angezeigt.

Tesla Fleet fragt ein waches Fahrzeug standardmäßig alle zehn Minuten ab. Nach
dem Einstecken wartet die Vorschau auf einen passenden Tesla-Messwert. Das
Ladefenster läuft bereits ab dem Einstecken. Die Vorschau zeigt den Zeitpunkt des
letzten verwendeten Messwerts und kennzeichnet Werte, die älter als zehn Minuten
sind, als Grundlage einer Schätzung. Ein neuerer Messwert löst eine Neuberechnung
aus. [Tesla-Fleet-Dokumentation](https://www.home-assistant.io/integrations/tesla_fleet/#data-updates)

### Vorschau ab jetzt neu planen

Der neue Button fragt für den bereits konfigurierten Tesla einmal einen
aktuellen Fleet-Ladestand ab und startet das eingestellte Vorschaufenster ab
dem Klick. Er funktioniert auch bei unbekanntem Einsteckzeitpunkt. Die
Wallbox muss verbunden sein und frische Messwerte liefern. Ein erfolgreicher
Abruf benötigt einen echten Tesla-Messzeitpunkt nach dem Klick; ein unveränderter
Prozentwert mit neuer Messzeit ist gültig.

Falls das Fahrzeug schläft, wird die zugehörige native Fleet-Wake-Schaltfläche
höchstens einmal verwendet. Fehlt sie oder begrenzt Tesla die Abfragen, zeigt
die Vorschau die Ursache. Der Abruf dauert insgesamt höchstens zwei Minuten.
Die passive Hintergrundabfrage bleibt bestehen. Ein eigener manueller Plan
verwendet seinen bestätigten Messwert; verändert sich die Ladung, kann über
denselben Button erneut geplant werden. Der Button startet keine Ladung.

Zum Aktualisieren die neue `ess-shadow-package.yaml`, das gesamte Verzeichnis
`custom_components/ess_tesla_soc` und `custom_templates/ess_shadow.jinja`
übernehmen. Vorhandene `configuration.yaml`, Fleet-Entitätszuordnung,
Brokerdaten und alle anderen Pakete erhalten. Home Assistant danach neu starten.
Für ein vorhandenes Dashboard genügt die Karte aus
[tesla-preview-button.yaml](tesla-preview-button.yaml); sie ruft das Script
`script.ess_tesla_preview_neu_planen` direkt auf. Dadurch kann Home Assistant
auch bei ausgefallenem MQTT einen Fehler am Button anzeigen.

Auch der Shadow-Flow braucht das Update. Sein MQTT-Broker muss **MQTT V5**
verwenden; Mosquitto 2 unterstützt das. Die beiden Eingänge sind auf
`Retain as published` und `Retain handling: 2` eingestellt. Diese Kombination
erhält das Retain-Kennzeichen und unterdrückt alte gespeicherte Anforderungen.

Zusätzliche Rechte: Home Assistant veröffentlicht nicht gespeicherte Nachrichten
mit QoS 1 auf `ess_control/cerbo/preview/tesla/replan` und
`ess_control/cerbo/preview/tesla/soc/response`; der Cerbo liest beide Topics.
Der bestehende Telemetrie- und Einstellungen-Verkehr bleibt bestehen.

### Tesla-SoC melden

Für die manuelle Variante das [optionale Paket](tesla-soc-bridge.example.yaml)
als `packages/tesla_soc_bridge.yaml` einbinden. Danach erscheint unter
**Preise & Ladeplan** die Karte
**Tesla-SoC manuell melden**.
Nach dem Einstecken den aktuellen Ladestand aus der Tesla-App eintragen und
**Messwert senden** drücken. Die Meldung liefert Telemetrie für die Vorschau.
Nach dem Senden steht die Eingabe wieder auf `−1` (leer).

Für eine automatische Fahrzeugabfrage siehe
[Tesla-Ladestand automatisch an den Ladeplan melden](custom_components/ess_tesla_soc/README.md).
Die Komponente wird unter `config/custom_components/ess_tesla_soc` eingerichtet.

## MQTT-Rechte für Einstellungen

Die bestehende MQTT-Verbindung von HA benötigt zusätzlich Leserechte auf
`ess_control/cerbo/settings/state` sowie Schreibrechte auf die Einstellungsthemen.

```text
ess_control/cerbo/settings/ev_max_price_ct_per_kwh/set
ess_control/cerbo/settings/house_battery_max_price_ct_per_kwh/set
ess_control/cerbo/settings/ev_fallback_enabled/set
ess_control/cerbo/settings/ev_fallback_hours/set
ess_control/cerbo/settings/ev_fallback_target_soc/set
ess_control/cerbo/settings/ev_fallback_usable_capacity_kwh/set
```

Das Paket sendet den einzelnen Zahlenwert oder `true` / `false` mit QoS 1 und
`retain: false`. Der Cerbo braucht Leserechte auf den sechs genannten Topics und
Schreibrechte auf `/settings/state`. Bestehende Rechte anderer Integrationen
beim Anpassen der Broker-ACLs berücksichtigen.

## Einmalig einrichten – gemeinsam beaufsichtigt

1. HA-Konfiguration sichern. Die **bestehende MQTT-Integration** muss die Topics
   `ess_control/cerbo/status`, `/plan` und `/availability` bereits lesen dürfen.
   Vorhandene `homeassistant:`, `packages:`, `mqtt:` und `recorder:`-Einstellungen
   prüfen und ergänzen, niemals durch diese Anleitung ersetzen oder doppelt
   anlegen. Das Paket ergänzt Sensoren, Einstellungen und zwei Recorder-Ausnahmen.
   Die zusätzlichen MQTT-Rechte stehen oben.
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
5. In HA die **tatsächlichen Entity-IDs** prüfen. `default_entity_id` ist nur
   ein Vorschlag für die erste Anlage; Kollisionen oder Umbenennungen können
   andere IDs erzeugen. Nicht mit alten Discovery-Sensoren verwechseln:

   ```text
   sensor.ess_shadow_status          sensor.ess_shadow_plan
   sensor.ess_shadow_process         sensor.ess_shadow_ev_power
   sensor.ess_shadow_session_energy  sensor.ess_shadow_battery_soc
   sensor.ess_shadow_min_soc         sensor.ess_shadow_current_price
   number.ess_shadow_ev_max_price    number.ess_shadow_house_max_price
   switch.ess_shadow_ev_fallback_enabled
   number.ess_shadow_ev_fallback_hours
   number.ess_shadow_ev_fallback_target_soc
   number.ess_shadow_ev_fallback_usable_capacity_kwh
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
   Quellenalter und unbekannte Werte gemeinsam prüfen. Die zwei Karten für
   Einstellungen ändern die Planungsparameter. Die übrigen Karten zeigen Messdaten
   und Vorschläge.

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
Zeitfenster mit Berliner Uhrzeit und Gesamtpreis in EUR/kWh. Die Spalten
**Tesla-Vorschlag** und **Dynamic ESS** stellen dieselben Preisintervalle gegenüber. Die Tesla-Spalte zeigt die geplante
Leistung sowie Fallback-Intervalle mit Kennzeichnung bei Überschreitung des
Wunschpreises. Die Dynamic-ESS-Spalte zeigt Ziel-SoC und Richtung und bleibt auch
bei gesperrtem Tesla-Plan auswertbar. Ältere Flows können in dieser Spalte
weiter die bisherige Hausakku-Vorschau liefern. Die Liste verwendet das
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
2. Die bisherige MQTT-Paketdatei und Makrodatei sichern. Das aktualisierte Paket
   nach `/config/packages/ess_shadow.yaml` und die
   [Makrodatei](custom_templates/ess_shadow.jinja) nach
   `/config/custom_templates/ess_shadow.jinja` kopieren. Die vorhandene Einbindung
   in `configuration.yaml` beibehalten. Konfiguration prüfen und HA neu starten.
3. Im Raw-Konfigurationseditor des ESS-Shadow-Dashboards die aktuelle Konfiguration
   sichern. Die Ansicht `ess-shadow-preise` durch die entsprechende Ansicht aus dem
   [Dashboard-YAML](ess-shadow-dashboard.yaml) ersetzen. Bei einem unveränderten
   Dashboard kann das ganze Dashboard-YAML übernommen werden.

## Prüfung und Entfernen

Lokal geprüft werden das ausgelieferte YAML und seine echten Markdown-/Makro-
Vorlagen mit einem begrenzten Python/Jinja-Modell. **Installierte HA-Abnahme,
Registry-/Recorder-Zusammenführung, MQTT-Laufzeit und native Oberfläche wurden
nicht geprüft.** Lokal: `python3 -m unittest discover -s home-assistant/tests -v`
(ab Repositorywurzel; Testpakete siehe `requirements-test.txt`).

Die Projektprüfungen verwenden Testdaten. Bei der gemeinsamen Inbetriebnahme
die MQTT-Statusdaten, die Karte und die Auswirkung einer bestätigten
Preisänderung gemeinsam mit den Live-Werten vergleichen.

Zum Entfernen nur das hinzugefügte Dashboard, die eigene Paketdatei/-Einbindung,
die eigene Makrodatei und die beiden hinzugefügten Recorder-Ausnahmen entfernen;
Konfiguration prüfen und beaufsichtigt neu starten. Bestehende Dashboards,
MQTT-Integration, Recorder-Regeln, Discovery-Entitäten und Node-RED beibehalten.

Offizielle Grundlagen: [Pakete](https://www.home-assistant.io/docs/configuration/packages/),
[MQTT-Sensoren](https://www.home-assistant.io/integrations/sensor.mqtt/),
[MQTT-Zahleneingaben](https://www.home-assistant.io/integrations/number.mqtt/),
[native Makros und Reload](https://www.home-assistant.io/docs/templating/custom-templates/),
[Markdown-Abhängigkeiten](https://www.home-assistant.io/dashboards/markdown/),
[Sections](https://www.home-assistant.io/dashboards/sections/),
[Istverlauf](https://www.home-assistant.io/dashboards/history-graph/),
[Recorder-Filter](https://www.home-assistant.io/integrations/recorder/).
