# Heizungs-Dashboard

## Umfang

Dieser Änderungsstand ist vom früheren, übergreifenden Dashboard-Entwurf getrennt. Er umfasst vorerst ausschließlich die Heizung. Grundlage ist der vorhandene Export `dashboard-heizung.json`; eine Live-Konfiguration wurde nicht eingelesen oder importiert.

## Darstellung und Navigation

Alle Ansichten verwenden native Sections mit höchstens drei Spalten und deaktivierter dichter Platzierung. Zustände und Temperaturen stehen im Überblick zuerst, gefolgt von Betriebszeiten und Navigation. Überschriften, Symbole und Anzeigekacheln vereinheitlichen die Darstellung für Smartphone, iPad und Desktop. Die Diagnose ist über Schaltflächen erreichbar und führt über einen festen Rückweg zum Überblick. Der bestehende Verweis auf `/dashboard-mqtt-geraete/uebersicht` bleibt erhalten.

Die fünf Ansichten behalten ihre bisherigen Pfade unter `/dashboard-heizung/`:

| Aktueller Titel | Stabiler Pfad |
| --- | --- |
| Überblick | `main` |
| Wärmepumpe | `warmepumpe` |
| Kessel & UVR16X2 | `elco-kessel` |
| Ölkessel · EMS | `kessel-esp` |
| Geräte & Diagnose | `mqtt-diagnose` |

## Erhaltener Bestand

- Alle **43 unterschiedlichen Entitätsreferenzen** bleiben erhalten. Ähnlich benannte Quellen von Wärmepumpe und Ölkessel wurden nicht vertauscht.
- Alle **12 ursprünglichen Verlaufs- und Statistikdiagramme** bleiben unverändert erhalten. Dazu gehören die beiden gemeinsamen Betriebszeitleisten mit jeweils exakt **48 Stunden** und den Quellen `binary_sensor.boiler_hpcompon` sowie `binary_sensor.boiler_heating_active`.
- Alle vorhandenen Bedienkarten und ihre Funktionen bleiben erhalten. Die 22 Anzeigekacheln sind ausdrücklich nur lesend: Karten- und Symbolaktionen für Tippen, Halten und Doppeltippen sind deaktiviert.

## Datenzustände und offene Prüfung

Die Statusvorlagen unterscheiden **Fehlend** (kein Zustandsobjekt in Home Assistant), **Unbekannt** (`unknown`) und **Nicht verfügbar** (`unavailable`). Fehlend ist keine bestätigte Aussage über einen Registry-Eintrag. Fehlende Messungen werden nicht durch `0` oder `off` ersetzt. Ein vorhandener Wert beweist keine aktuelle Geräteverbindung.

Die zehn bisherigen UVR-Quellen – sechs Eingänge und vier Ausgänge – bleiben erhalten. Hinweise auf fehlende oder nicht verfügbare Daten erscheinen abhängig vom gemeldeten Zustand. Die tatsächliche UVR-Anbindung muss weiterhin live geprüft werden.

Ein aktuelles Raum-/Bereichsregister liegt nicht vor; neue Raumzuordnungen wurden nicht ergänzt. Die lokalen Struktur- und Vorlagenprüfungen ersetzen keine Abnahme im Home-Assistant-Browser. Live-Import und Darstellungsprüfung auf Smartphone, iPad und Desktop stehen noch aus.

## Abgleich mit EMS-ESP vom 23.12.2026

Die beiden Temperaturkacheln wurden anhand der offiziellen [Entitätsreferenz](https://emsesp.org/de/Modbus-Entity-Registers) fachlich berichtigt:

| Bestehende Entität | Anzeigename |
| --- | --- |
| `sensor.boiler_hptc0` | Wärmeträger Rücklauf (TC0) |
| `sensor.boiler_hptc1` | Wärmeträger Vorlauf (TC1) |

Die vorherige Bezeichnung „Kältemittel“ war für diese EMS-ESP-Kurznamen unzutreffend. Die Datenquellen bleiben erhalten; die genaue Einbausituation ist weiterhin am Gerätemodell zu prüfen.

Für die weitere Live-Prüfung:

- **Gerätezuordnung:** Entitätsregister und MQTT-Discovery müssen jeden Wert dem richtigen Gateway zuordnen. Kurze und lange Namensformate sind dokumentiert; ähnliche Namen allein bestätigen keine Zuordnung. Insbesondere die generischen `system_*`-Werte und die beiden gedämpften Außentemperaturen bleiben zu klären. Siehe [MQTT-Einrichtung](https://emsesp.org/de/Configuring).
- **Verfügbarkeit:** MQTT-Verbindung, EMS-Busstatus und frische Heartbeat-Nachrichten getrennt prüfen. Das [MQTT-Handbuch](https://emsesp.org/de/MQTT) beschreibt `status`, `heartbeat` und `bus_status`; ein gespeicherter Messwert genügt nicht als Verbindungsnachweis.
- **Fehlende Werte:** In EMS-ESP Geräte und Anpassungen vergleichen: Welche Werte werden tatsächlich geliefert, welche sind ausgeblendet oder von MQTT ausgeschlossen? Die allgemeine Entitätsliste beweist keine Unterstützung durch das konkrete Gerät. Siehe [Entitäten anpassen](https://emsesp.org/de/Configuring).

Firmwareversion, erkannte Gerätemodelle und Produkt-IDs sind vor weiteren Ergänzungen zu erfassen. Dieser Dokumentationsabgleich ersetzt keine Live-Prüfung und verändert keine Heizungssteuerung.
