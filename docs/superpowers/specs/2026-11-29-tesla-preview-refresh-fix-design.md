# Tesla-Vorschau: neue Ladestandsmessung zuverlässig übernehmen

Am 29.11.2026 ausdrücklich beauftragt: den Fehler bei der Ladestandsaktualisierung mit Superpowers beheben, damit die Tesla-Vorschau einen Ladeplan erstellen kann. Die Ladeautomatik bleibt aus. Das vorhandene Verhalten und der bestehende Vorschauvertrag sind die Vorgabe; keine neue Planungsfunktion wird entworfen.

## Beobachtung und Diagnose

Die normale MQTT-SoC-Übertragung liefert neue Original-Messzeitpunkte, während eine gleichzeitig angeforderte Vorschau mit FRESH_SOC_TIMEOUT endet. Beide HA-Pfade verwenden vehicle_report und denselben ausgewählten Fleet-Koordinator. Der explizite Pfad liest dessen Daten ausschließlich nach async_refresh und ersetzt vor jedem weiteren Versuch den vorherigen Datensatz. Ein minimal nach vorn abweichender Fahrzeug-Messzeitpunkt wird zunächst korrekt abgewiesen; nach Ablauf der Wartezeit könnte genau dieser Originaldatensatz gültig sein, wird aber vor der Prüfung durch einen erneut minimal zukünftigen Datensatz ersetzt. Dieser Ablauf muss offline reproduziert werden, bevor Produktcode geändert wird. Die tatsächliche installierte HA-Version ist 2026.10.4; Live-Dateien und Zeitangaben soweit zugänglich lesend abgleichen.

## Korrektur und Grenzen

Die vorhandene, eindeutig diesem Fahrzeug zugeordnete Koordinator-Messung vor einer weiteren Abfrage erneut prüfen. Nur einen unverändert übermittelten Tesla-Messzeitpunkt nach der Anforderung und spätestens zum Prüfzeitpunkt akzeptieren. Einen kurzfristig zukünftigen Messwert später erneut prüfen; keine Toleranz, Ersatzuhrzeit oder Wiederverwendung eines vor der Anforderung gemessenen Werts einführen. Vor und nach Warte-/Abfragegrenzen Fahrzeugidentität, Status, Rate-Limit und Fehler weiterhin prüfen. Bestehende Aufweckregeln des vom Nutzer auslösbaren Diensts bleiben erhalten; während Entwicklung und Installation wird der Dienst nicht ausgelöst.

Alternativen: reine Verlängerung der Wartefrist behebt das fortlaufende Ersetzen nicht. Das Zulassen zukünftiger oder alter Messwerte schwächt den vorhandenen Vertrag. Beides passt nicht zum beauftragten Fehlerfix. Die kleine erneute Prüfung ist die technische Entscheidung des Agenten und muss durch den reproduzierten Fehler gestützt werden.

Unverändert: MQTT-Themen, sechs Felder der erfolgreichen korrelierten Antwort, Original-Messzeitpunkt, 120 Sekunden HA-Gesamtbudget und 130 Sekunden Node-RED-Wartefrist, 10 Sekunden Mindestabstand erzwungener Abfragen, Fehlertexte/-codes, die bestehende Ladungsplanung und alte Historie. Keine Lade-, Stopp-, Strom-, Modus-, Test- oder Aufweckaktion bei Entwicklung/Installation. Beide schreibenden Node-RED-Tabs bleiben deaktiviert, alle vier Freigaben false.

## Beleg

Regression mit gleichbleibendem SoC und bei jeder Abfrage um wenige Millisekunden zukünftigem Originalzeitpunkt: vorher Timeout, nachher genau eine Abfrage und erfolgreiche korrelierte Antwort nach Ablauf der echten Messzeit. Alte/gleiche Zeit, dauerhaft zukünftige Werte, falsches Fahrzeug, Abbruch, Rate-Limit, MQTT-Fehler und parallele Anforderung bleiben gesperrt. Eine Offline-Kette aus echtem HA-Dienst, Node-RED-Reducer und Tesla-Vorschau muss einen SoC-basierten Plan trotz gesperrter alter Tageshistorie erzeugen. Native Prüfung und exakter Datei-Readback vor HA-Neustart. Live-Vorschau wird erst durch den Nutzer selbst ausgelöst; keine eigenständige Anlagenprobe.
