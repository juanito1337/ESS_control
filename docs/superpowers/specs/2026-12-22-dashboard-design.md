# Home-Assistant-Oberflächen: Design und Bestandserhalt

## Auftrag und Ausgangspunkt

Die bestehenden Oberflächen werden für Smartphone, iPad, Desktop und ein späteres Wanddisplay überarbeitet. Grundlage ist die vom Betreiber gelieferte Übergabe und der am 22.12.2026 über GitHub gelesene Branch `feature/cerbo-test-flow`, Commit `434dc202643e3bc22c1296f3d749a4a743efec2d`. Die Überarbeitung der Oberfläche ist beauftragt. Die Aktivierung von Ladeautomationen ist ausdrücklich nicht beauftragt.

Die lokalen Dienste sind aus der Entwicklungsumgebung nicht erreichbar. Daher werden ausschließlich die veröffentlichten Konfigurationsexporte verändert. Ein Abgleich mit Live-Konfiguration, Geräte-/Bereichsregister, MQTT-Verkehr und tatsächlicher Browserdarstellung steht aus. Die vier Originalexporte und die ESS-YAML-Vorlage wurden vor Änderungen separat gesichert; alle eingelesenen Dateien wurden gegen die Git-Blob-IDs geprüft.

## Gestaltungsentscheidung

Native Sections, Heading-, Markdown-, Tile-, Navigations- und Verlaufskarten bilden die Oberfläche. Die maximale Spaltenzahl beträgt drei; die Reihenfolge bleibt auf schmalen Bildschirmen stabil. Eine individuelle neue Kartenbibliothek oder ein neues Theme wird nicht installiert. Diese Wahl baut auf den bereits vorhandenen nativen Karten auf und hält die Wartung überschaubar. Ein vollständig eigenes Frontend oder ein zusätzliches HACS-Designsystem würde mehr Abhängigkeiten und eine zweite Bedienlogik erzeugen und gehört nicht zu diesem Auftrag.

Wichtige Zustände und Messwerte stehen zuerst. Ausführliche Diagnose bleibt über eindeutige Unterseiten erreichbar. Technische Namen werden nur dort umbenannt, wo die vorhandenen Exporte die Bedeutung eindeutig belegen. Vorhandene View-Pfade und Entitätsverweise bleiben erhalten. Neue Geräte, Räume oder Integrationen werden ohne Live-Nachweis nicht erfunden.

## Unverhandelbare Funktionen

- Alle 367 aktivierten MQTT-Entitäten bleiben in der zentralen Übersicht erreichbar. Alle 13 bestehenden Gerätepfade bleiben erhalten. Elf beim alten Export deaktivierte Entitäten sind historische Bestandsinformation und keine laufend abgefragte Registry-Zahl.
- Die zentrale Geräteübersicht bleibt lesend. Bei neuen Tile-Karten sind alle Karten- und Symbolaktionen ausdrücklich `none`; Features werden dort nicht ergänzt. Erlaubt ist Navigation.
- Fehlendes Zustandsobjekt, `unknown` und `unavailable` werden getrennt dargestellt. Ein vorhandener Wert beweist keine aktuelle Geräteverbindung. Empfangszeit oder retained MQTT gilt nicht als Lebenszeichen.
- Die bestehenden ESS-Makros mit Statusalter, Quellenalter, Planidentität, Sperrgründen und Tesla-Messzeit bleiben erhalten. Es gibt keine Ersatzwerte `0` oder `off` für fehlende Messungen.
- Beide Heizungs-Betriebszeitleisten behalten exakt 48 Stunden und die Entitäten `binary_sensor.boiler_hpcompon` und `binary_sensor.boiler_heating_active`.
- Die zehn ungeklärten UVR-Referenzen bleiben erhalten und werden als zu prüfende Quelle gekennzeichnet. Ähnlich benannte EMS-Entitäten werden nicht vertauscht.
- Bestehende Bedienfunktionen werden erhalten; neue Ladefreigaben, Leistungsaktionen oder automatische Aufweckvorgänge werden nicht ergänzt oder ausgelöst.
- Node-RED-Flows, Pakete, Integrationen, Journale und Bilanzdaten bleiben außerhalb dieser Oberflächenänderung. Insbesondere wird `SESSION_RESTART_UNCERTAIN` nicht durch Zurücksetzen umgangen.

## Prüfung und Auslieferung

Die Prüfung umfasst syntaktisch gültiges JSON/YAML, unveränderte Entitätsmengen und Bestandspfade, erlaubte Aktionen, Verläufe und gerenderte Statusvorlagen mit fehlenden, unbekannten und nicht verfügbaren Werten. Bereits vorhandene Home-Assistant-Tests werden ausgeführt. Eine unabhängige Durchsicht prüft die Änderungen.

Die Änderung wird separat von der Produktionsinstallation bereitgestellt. Vor einer späteren Live-Übernahme sind die tatsächlichen aktuellen Dashboards privat zu sichern und mit den Exporten abzugleichen. Die Abschlussdokumentation unterscheidet nachweislich geänderte Dateien, lokal geprüfte Eigenschaften und noch offene Live-Prüfungen.
