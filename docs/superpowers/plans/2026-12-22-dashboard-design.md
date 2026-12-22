# Dashboard-Gestaltung: Umsetzungsplan

**Ziel:** Die vier vorhandenen Dashboard-Exporte übersichtlich und einheitlich gestalten, bei vollständigem Erhalt der Entitäten und Sicherheitssemantik.

**Grundlage:** [Design und Bestandserhalt](../specs/2026-12-22-dashboard-design.md). Basis ist `434dc20`; die Umsetzung erfolgt in einer isolierten Kopie der benötigten Repository-Dateien. Der vollständige Originalbaum wird beim Anlegen einer GitHub-Änderung als Basis verwendet.

**Technik:** Native Home-Assistant-Karten, JSON, vorhandene Jinja-Vorlagen; Python-Unittest für lokale Prüfungen. Keine neue Laufzeitabhängigkeit in Home Assistant.

## Aufgaben

- [x] Zentrale Geräteübersicht: vorhandene 13 Gerätepfade nach Wärmepumpe, Ölkessel, Zigbee/Außenlicht und ESS gruppieren; lesende Messwertkacheln und verständliche Statuszusammenfassungen ergänzen; alle 367 vorhandenen Referenzen erhalten.
- [x] Heizung und Außenlicht: Navigation, Überschriften, Abstände und Hauptwerte vereinheitlichen; Diagnose unterordnen; beide 48-h-Betriebszeitleisten und sämtliche bestehenden Steuerkarten erhalten. Fehlende UVR-Quellen und ungeklärte Verbindungen verständlich darstellen.
- [x] ESS: Überblick und Planstatus vor Einstellungen anordnen; technische Diagnose unterordnen; bestehende Status-/Planmakros und Bedienfunktionen erhalten. Unbekannte Sperrgründe nicht als Freigabe darstellen. Die generische ESS-YAML-Vorlage nur kompatibel optisch anpassen; ihr Funktionsumfang unterscheidet sich bewusst vom Live-Export.
- [x] Prüfungen: Referenzmengen und Pfade gegen Originalexporte vergleichen, Aktionen begrenzen, beide Heizungsverläufe prüfen, Statusvorlagen mit fehlenden/unbekannten/nicht verfügbaren Werten rendern, bestehende Python-Tests ausführen.
- [ ] Unabhängige Prüfung und Abschluss: Ergebnisse und Grenzen dokumentieren, zusätzliche Geräte mit ihren fehlenden Nachweisen auflisten, überprüfbare Änderung für den vorhandenen Entwicklungsbranch bereitstellen.

## Besonders zu prüfende Fälle

1. Schreibbare Entitäten dürfen in der bisher lesenden MQTT-Übersicht nicht durch native Standardaktionen steuerbar werden.
2. Ein fehlender Plan oder fehlender Sperrgrund darf nicht zu einer positiven Freigabeaussage führen.
3. Ein Gerät ohne aktive Entitäten bekommt einen neutralen Leerzustand, keine positive Verfügbarkeitsbehauptung.
4. Wärmepumpen- und Ölkessel-Entitäten mit ähnlichen Namen bleiben getrennt.
5. Historische Beobachtungen aus der Übergabe dürfen nicht als heutiger Verbindungszustand erscheinen.

## Laufender Stand

- GitHub-HEAD und alle benötigten Quelldateien gelesen; Prüfsummen stimmen.
- Originale Dashboard-Exporte separat gesichert. Keine Live-Sicherung behauptet.
- Live-Zugriff aus dieser Umgebung fehlgeschlagen; keine Geräteaktionen ausgeführt.
- Fehlende lokale Jinja-Testabhängigkeit isoliert ergänzt; kein Home-Assistant-Paket verändert.

- Unabhängige Prüfung: ursprüngliche Referenzen, Bedienkarten, Graphen und 102 Navigationsziele geprüft.
- Drei unbestätigte Aussagen zum deaktivierten Automatikzustand in neutrale Aussagen über den Anzeigeumfang geändert.
- Sonderzeichen in drei Diagnose-Tabellen werden maskiert; Fehler mit Test reproduziert und behoben.
- Abschließender Gesamtlauf: 183 Tests, 178 bestanden, fünf vorhandene Eigentümer-/Rechteprüfungen umgebungsbedingt übersprungen; keine Fehler. Alle zwölf neuen Export-Prüfungen bestanden.
