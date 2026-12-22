# Überarbeitete Hausoberfläche

## Stand und Umfang

Diese Überarbeitung basiert auf dem GitHub-Branch `feature/cerbo-test-flow`,
Commit `434dc202643e3bc22c1296f3d749a4a743efec2d` vom 09.12.2026.
Der Branchstand wurde am 22.12.2026 erneut abgefragt und stimmte mit der
Übergabe überein. Die Änderungen betreffen die Oberfläche und ihre lokalen
Prüfungen. Sie sind noch nicht in der laufenden Home-Assistant-Installation
gespeichert oder auf dem tatsächlichen iPad visuell abgenommen.

Home Assistant und Node-RED waren aus der Entwicklungsumgebung nicht
erreichbar. Auch der Browserzugriff scheiterte an einem Zertifikats- und
Zugriffsfehler. Daraus folgt keine Aussage über den Zustand der Dienste
im Heimnetz. Aktuelle Räume, Geräte, Integrationen, installierte Version,
MQTT-Nachrichten und Kontoberechtigungen konnten nicht neu abgefragt werden.

Die Originalexporte wurden vor der Bearbeitung separat gesichert. Zusätzlich
bleiben sie unverändert im genannten Ausgangscommit verfügbar. Die eingelesenen
Dateien wurden gegen ihre Git-Blob-IDs geprüft. Diese Sicherung enthält die
Repository-Exporte und ersetzt keine aktuelle private Live-Sicherung.

## Was sich ändert

| Datei | Gestaltung und Verhalten |
| --- | --- |
| `dashboard-mqtt-geraete.json` | Übersicht nach Wärmepumpe, Ölkessel, Zigbee/Außenlicht und ESS; lesende Messwertkacheln; verständliche Statusübersichten; alle 367 vorhandenen aktiven Entitäten auf ihren bisherigen 13 Gerätepfaden. |
| `dashboard-heizung.json` | Einheitliche Sections mit Betriebszuständen und Temperaturen zuerst; klare Funktionsnavigation; erreichbare Diagnose; sämtliche vorhandenen Steuerkarten und Diagramme erhalten. |
| `dashboard-ausenlicht.json` | Gemeldete Licht- und Verbindungszustände, vorhandene Lichtbedienung und untergeordnete Diagnose klar angeordnet. |
| `ess-shadow.json` | Energieübersicht, geschützte Fahrzeug-/Hausakku-Zusammenfassungen und Planstatus vor den Einstellungen; eigene Unterseiten für Energieverläufe und Planungseinstellungen; bestehende Funktionen erhalten. |

Die Hauptansichten verwenden native Sections mit höchstens drei Spalten und
stabiler Reihenfolge. Schmale Bildschirme ordnen die Sektionen untereinander
an. Die konkret nötige Scrollstrecke und Darstellung auf dem vorhandenen iPad
sind noch live zu prüfen. Es wurde keine neue Home-Assistant-Abhängigkeit
installiert. Die Karte `map` wurde nicht verändert; ihr Export lag nicht vor.

Alle bisherigen View-Pfade bleiben erreichbar. Ergänzt wurden im ESS-Dashboard:

- `ess-verlauf`: die unveränderten 24-Stunden-Istverläufe.
- `ess-einstellungen`: die vorhandenen Preisgrenzen und Parameter der Vorschau.

Die generische Vorlage `../ess-shadow-dashboard.yaml` erhielt nur kompatible
Gestaltungsanpassungen. Sie ist bewusst kein identischer Ersatz für den
individuell erweiterten Export `ess-shadow.json`.

## Zustände richtig lesen

- **Fehlend:** Home Assistant liefert für die referenzierte ID kein
  Zustandsobjekt. Ob die Entität unregistriert, deaktiviert oder noch nicht
  geladen ist, muss bei Bedarf im Register geprüft werden.
- **Unbekannt:** Die Entität hat den Zustand `unknown`. Das kann beispielsweise
  auch bei einer noch nie betätigten Schaltfläche vorkommen und belegt keinen
  Hardwarefehler.
- **Nicht verfügbar:** Home Assistant meldet `unavailable`. Die Anzeige allein
  unterscheidet einen Verbindungsfehler nicht von einem nicht unterstützten Wert.
- **Wert vorhanden / Mit Zustand:** Ein anzeigbarer Zustand ist vorhanden. Das
  ist keine Bestätigung, dass das Gerät gerade online ist oder eine frische
  MQTT-Nachricht gesendet hat.

Die Zahl von elf deaktivierten Entitäten stammt aus der Bestandsaufnahme vom
09.12.2026 und ist ausdrücklich keine aktuelle Registry-Abfrage. Das bekannte
Gerät ohne aktive Entitäten bekommt einen neutralen Leerzustand.

Die bestehenden ESS-Makros prüfen weiterhin Datenalter, Quellalter und
Planidentität. Sie werden bei den ergänzten Zusammenfassungen wiederverwendet.
Fehlende oder alte Messwerte werden nicht durch null oder „aus“ ersetzt. Die
Diagnose zeigt bei fehlenden Plandaten keinen irreführenden Text
„Kein Sperrgrund gemeldet“ mehr. Ein fehlender Sperrgrund ist keine Ladefreigabe.

## Erhaltene Funktionen und Sicherheitsgrenzen

- Beide Heizungs-Betriebszeitleisten zeigen weiterhin 48 Stunden für
  `binary_sensor.boiler_hpcompon` und `binary_sensor.boiler_heating_active`.
  Es wurden keine Tages-Laufzeitsummen daraus gemacht. Alle zwölf vorhandenen
  Heizungs-History-/Statistik-Karten blieben strukturell unverändert.
- Die zentrale Geräteübersicht bleibt vollständig lesend. Bei neuen
  Messwertkacheln sind auch Symbolaktionen ausdrücklich deaktiviert.
- Bestehende Heizungs-, Licht- und ESS-Bedienelemente bleiben erhalten. Es
  wurden keine neuen Leistungs- oder Ladeaktionen ergänzt oder ausgeführt.
- Der vorhandene Vorschau-Button kann bei einem späteren bewussten Klick
  weiterhin die konfigurierte Tesla-Abfrage anstoßen. Er wurde nicht zur
  Prüfung betätigt.
- Keine Änderung an Node-RED-Flows, Paketen, Integrationscode, Geräte- oder
  Bereichsregistern, Zugangsdaten, Sitzungsjournalen oder Bilanzdaten.
- `SESSION_RESTART_UNCERTAIN` bleibt als Planungsproblem sichtbar.
  Die Freigabe zur Aktivierung der Ladeautomatik ist nicht Bestandteil dieser
  Oberflächenänderung. Der aktuelle deaktivierte Zustand der Live-Tabs muss
  vor einer Übernahme gesondert bestätigt werden.

## Geräte und noch offene Zugänge

Die folgenden Angaben stammen aus der Übergabe bzw. den vorhandenen Exporten.
Sie sind keine neuen Live-Messungen. Neue Geräte wurden ohne eindeutige
Live-Zuordnung nicht angelegt.

| Bereich / Quelle | Noch zu prüfen | Benötigte Voraussetzung |
| --- | --- | --- |
| EMS-ESP Wärmepumpe und Ölkessel | Welche nicht verfügbaren Werte von der jeweiligen Anlage unterstützt werden; Geräte-/Bereichszuordnung. | Aktuelle EMS-ESP-Geräteinformationen, HA-Register und frische MQTT-Telemetrie; kein bestätigter zusätzlicher Zugangsdatenbedarf. |
| UVR, Eingänge 1–6 und Ausgänge 13–16 | Die zehn bisherigen IDs sind als Referenzen erhalten. Ihre Quelle war in der Übergabe weder registriert noch im beobachteten MQTT-Verkehr vorhanden. | Tatsächliche Datenquelle bzw. deren Anbindung wiederherstellen und die Zuordnung aller zehn Messwerte nachweisen. |
| `zigbee-haus-rechts-vorne` und zwei Paulmann-Leuchten | Die frühere Offline-Beobachtung neu überprüfen. | Bridge-Verbindung, frische Verfügbarkeitsmeldungen und die Zuordnung der Leuchten prüfen; nicht allein auf retained Meldungen vertrauen. |
| `zigbee-haus-links-vorne` | Früher online; heutige Erreichbarkeit offen. | Aktueller Verbindungsnachweis. |
| `Zigbee_Router_Treppenhaus`, `Zigbee_Router_Home` | Welche Geräte und Entitäten dazugehören und ob sie aktuell senden. | Aktuelle Topics, eindeutige Gerätekennungen und vorhandene Discovery-Konfiguration. |
| `sigbee_home_front_right`, `zigbee2mqtt_keller_strom` | Ob eigenständige Quellen oder Überschneidungen mit vorhandenen Bridges vorliegen. | Live-Zuordnung und belastbare Verfügbarkeit; Namen allein reichen nicht. |
| `tele/sonoff/LWT` | Gerät, Nutzdaten und Verfügbarkeitslogik bestimmen. | Frische Telemetrie und passender Discovery-/Integrationsstand; ein gespeichertes LWT-Topic reicht nicht. |
| Frigate / drei Kameras | Vorhandene Kamera-Entitäten, Ereignissensoren und Stream-Zugänge zuordnen. | Zugriff auf die bestehende Frigate-/HA-Konfiguration; etwaige Stream-Anmeldung nur lokal hinterlegen. |
| Tesla Fleet | Laut Übergabe fehlt `vehicle_cmds`, weshalb kein Aufwecken-Button angelegt wurde. | Betreiber muss „Vehicle Commands“ für die vorhandene Tesla-Anwendung erlauben und Home Assistant erneut authentifizieren. Bestehende Integration erhalten; danach Aufwecken und einen echten neuen Akkumesszeitpunkt prüfen. Ladeautomatik bleibt deaktiviert. |

Eine veraltete Tesla-Anzeige `charging` wird nicht als aktueller Ladevorgang
gewertet. Passwörter, Zugriffstokens, OAuth-Antworten und private Live-Exporte
gehören weiterhin außerhalb dieses Repositorys.

## Übernahme in die laufende Installation

1. In einer Umgebung mit Zugang zur Installation den aktuellen Git- und
   Dashboard-Stand erneut prüfen. Die vier aktuell laufenden Dashboard-
   Konfigurationen privat sichern, mit den Ausgangsexporten vergleichen und
   lokale Änderungen berücksichtigen. Kein pauschales Überschreiben bei Abweichungen.
2. Die JSON-Dateien enthalten reine Lovelace-Konfigurationen. Im Raw-Editor
   des jeweiligen **vorhandenen** Dashboards übernehmen. Dashboard-ID und
   URL-Pfad beibehalten; keine neuen Dashboards mit gleichen Pfaden anlegen.
   Nur diese vier Oberflächen übernehmen, keine Flows oder Pakete nebenbei.
3. Nach jedem Speichern die Konfiguration wieder öffnen bzw. zurücklesen und
   mit der übernommenen Datei vergleichen. Anschließend die Entitätsverweise
   gegen die aktuelle Zustands-/Entitätsliste prüfen. Bekannte ungeklärte
   UVR-Referenzen dokumentieren, statt andere Messwerte einzusetzen.
4. Auf Smartphone, iPad und Desktop visuell prüfen: Titel und Werte vollständig,
   Navigation und Zurück-Schaltflächen funktionieren, Bedienflächen erreichbar,
   keine abgeschnittenen Tabellen. Die 48-h-Heizungsbalken sowie fehlende,
   unbekannte und nicht verfügbare Zustände gezielt betrachten.
5. Zur visuellen Abnahme keine Ladefreigaben, echten Ladevorgänge oder
   Leistungsänderungen auslösen. Bei einer Layoutstörung ausschließlich das
   betreffende Dashboard aus seiner privaten Sicherung wiederherstellen.

## Lokale Prüfungen

Aus der Repository-Wurzel, mit den bereits dokumentierten Testabhängigkeiten:

```bash
python -m unittest discover -s home-assistant/tests -v
```

`test_dashboard_exports.py` prüft die vier gespeicherten Exporte zusätzlich zu
den bestehenden Tests der ESS-Vorlagen. Die Referenzdatei in
`tests/fixtures/dashboard-export-baseline.json` hält Entitäten, Pfade und
explizite Geräteaktionen des Ausgangscommits fest. Geprüft werden insbesondere
Bestandserhalt, rein lesende MQTT-Kacheln, Navigationsziele, beide 48-h-Verläufe
und gerenderte Statusvorlagen bei fehlenden bzw. nicht verfügbaren Daten.

Diese Tests ersetzen keine Home-Assistant-Schema-, Recorder-, MQTT- oder
Browserabnahme der laufenden Anlage.

## Offizielle Grundlagen

- [Sections und responsive Anordnung](https://www.home-assistant.io/dashboards/sections/)
- [Tile-Karten und ihre Standardaktionen](https://www.home-assistant.io/dashboards/tile/)
- [Markdown-Vorlagen und Entitätsabhängigkeiten](https://www.home-assistant.io/dashboards/markdown/)
- [Tesla Fleet und Berechtigungen](https://www.home-assistant.io/integrations/tesla_fleet/)

## Prüfergebnis am 22.12.2026

Der abschließende Gesamtlauf umfasste **183 Tests**: **178 bestanden**,
fünf bestehende Installer-Prüfungen zu fremden Eigentümern bzw. abweichenden
Dateigruppen wurden wegen fehlender Root-/Gruppenrechte übersprungen.
Es gab keine Testfehler. Alle **zwölf neuen Dashboard-Export-Prüfungen** bestanden.
Die unabhängige Durchsicht bestätigte Bestandserhalt und gültige Navigation.
Die dabei gefundenen Formulierungs- und Tabellenprobleme wurden behoben und
gezielt erneut geprüft. Die Live- und Browserabnahme steht weiterhin aus.
