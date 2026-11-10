# ESS Shadow · Paket für Cerbo GX und Home Assistant

Der Shadow-Flow schlägt Ladeintervalle für die Wallbox vor. In Home Assistant
zeigt **Preise & Ladeplan** je Tibber-Zeitfenster den Preis und die zeitlich
passende Ladeempfehlung. Die Karte **Hausakku** zeigt
die geplante Anhebung und den Rücksetzzeitpunkt. Tatsächliche Ladevorgänge
stehen im **Verlauf**.
Die Wallbox und das ESS laufen während der Beobachtung mit ihren bestehenden
Reglern.

## Node-RED gemeinsam aktualisieren

1. Den aktiven Shadow-Tab und die gesamte Node-RED-Konfiguration samt
   Credentials privat sichern. Beide Session-Dateien und vorhandene
   Recovery-Audits erhalten. Aktuelle Dienste und die Werte im Block
   **LOCAL CONFIG** dokumentieren.
2. **Bei passendem installierten Graphen** aktualisieren wir die Shadow-Nodes
   gezielt. Die vorhandenen Dienstbindungen sowie die HTTP- und MQTT-Nodes
   mit ihren lokalen IDs und Anmeldedaten werden beim Abgleich übernommen.
   Die genaue Änderung hängt vom installierten Stand ab. Wenn diese
   Zuordnung im Editor nicht eindeutig ist, vor dem Deploy stoppen.
3. **Wenn ein Ersatzimport nötig ist**, aus dem bisherigen Shadow-Tab einen
   privaten JSON-Export mit dem Tab selbst erstellen. Nach dem Entpacken im
   Verzeichnis `Node-RED` kann Node.js die Dienstzuordnungen übernehmen:

   ```sh
   node scripts/copy-shadow-services.mjs ALT-privat.json NEU-privat.json
   ```

   Das Werkzeug kopiert 13 eindeutige Victron-Dienstzuordnungen in den
   ausgelieferten Graphen. Den privaten Export und die private Ausgabe lokal
   behalten. Standortwerte, Preisgrenzen, Tibber-Bearer-Token und die
   MQTT-Verbindung sind getrennt zu prüfen und bei einem neuen Node lokal
   einzutragen. Bei fehlender oder widersprüchlicher Zuordnung stoppt das
   Werkzeug. Für einen Erstimport ist `Node-RED/flows-ess-shadow.json` die
   Importdatei. Beim Austausch den alten Tab zuerst deaktivieren. Vor dem
   Deploy prüfen, dass nur ein Shadow-Tab aktiv ist und allein in dieselben
   Journaldateien schreibt.
4. Beide Journal-Leseergebnisse, 13 Live-Messwerte, MQTT-Status und Tibber-Preis
   gemeinsam prüfen. `SESSION_RESTART_UNCERTAIN` verlangt belegte
   Sitzungsdaten. Die Sitzungsdateien dafür erhalten. Siehe **SHADOW_RECOVERY.md**
   für den beaufsichtigten Abgleich.

### Einstellungen bei Erstimport oder Ersatz

Im System-Eingang **soc** den Dienst **Venus system (0)** und **Battery State
of Charge (%)** wählen. Im ESS-Eingang **minSoc** den Dienst **Venus settings**
und **Minimum Discharge SOC (%)** wählen. Alle elf EV-Eingänge lesen dieselbe
Wallbox. Die vorgegebenen Messpfade müssen zu den ausgewählten Messungen
passen. Die Eingänge sollen auch unveränderte Werte regelmäßig melden.

| Eingang | Messpfad |
| --- | --- |
| `evStatus`, `evMode` | `/Status`, `/Mode` |
| `evSetCurrent`, `evMaxCurrent`, `evCurrent` | `/SetCurrent`, `/MaxCurrent`, `/Current` |
| `evPower`, `evL1Power`, `evL2Power`, `evL3Power` | `/Ac/Power`, `/Ac/L1/Power`, `/Ac/L2/Power`, `/Ac/L3/Power` |
| `evSessionEnergy`, `evSessionTime` | `/Session/Energy`, `/Session/Time` |

Im Function-Node **LOCAL CONFIG: non-secret site limits** nur das Objekt
`local` mit den geprüften Standortwerten ausfüllen.

| Feld | Eintrag |
| --- | --- |
| `EV_PHASES` | 1 oder 3 tatsächlich verwendete Phasen |
| `EV_PHASE_INDEXES` | Liste der verwendeten Phasen, `0` für L1, `1` für L2, `2` für L3 |
| `GRID_CONNECTION_LIMIT_KW` | Zulässige Anschlussleistung in kW |
| `GRID_RESERVE_KW` | Freigehaltene Leistung für andere Verbraucher in kW |
| `GRID_PHASE_LIMIT_A` | Drei zulässige Phasenströme in A |
| `GRID_PHASE_RESERVE_A` | Drei freigehaltene Phasenströme in A |

Im selben Block legst du die Preisgrenzen unabhängig voneinander fest.
Die Eingabe verwendet EUR/kWh und einen Dezimalpunkt.

| Feld | Eingabe |
| --- | --- |
| `EV_MAX_PRICE_EUR_PER_KWH` | Tesla-Preisgrenze. `0.30` entspricht 30 ct/kWh. |
| `HOUSE_BATTERY_TARGET_MIN_SOC` | Ziel für den angehobenen Mindest-SoC. Vorgabe `80` Prozent. |
| `HOUSE_BATTERY_MAX_PRICE_EUR_PER_KWH` | Hausakku-Preisgrenze. Bei `null` wartet die Vorschau auf deine Eingabe. |

Den vorhandenen Tibber-Token im **Tibber HTTPS**-Node in das lokale
Bearer-Tokenfeld eintragen. Beide MQTT-Ausgänge nutzen denselben lokalen
Broker. Zugangsdaten im lokalen Broker-Dialog eintragen und die
Publish-Rechte auf die Shadow-Topics prüfen. Home Assistant liest die
vorhandenen Topics mit seiner MQTT-Integration.

## Home Assistant aktualisieren

1. `Home-Assistant/config/custom_templates/ess_shadow.jinja` nach
   `/config/custom_templates/ess_shadow.jinja` kopieren. Die Aktion
   `homeassistant.reload_custom_templates` lädt die Vorlage.
2. Die YAML aus `Home-Assistant/ess-shadow-dashboard.yaml` im
   Raw-Konfigurationseditor des ESS-Shadow-Dashboards übernehmen. Bei einem
   angepassten Dashboard die Ansicht `ess-shadow-preise` und die
   gewünschten Karten gezielt ersetzen.
3. Das bereits installierte MQTT-Paket kann weiterverwendet werden. Bei der
   Ersteinrichtung die Paketdatei unter
   `Home-Assistant/config/packages/ess_shadow.yaml` nach `/config/packages/`
   kopieren und nach **Home-Assistant/README.md** einbinden.

## Bei der ersten Beobachtung

- **Preise & Ladeplan** zeigt veröffentlichte Preise für heute und morgen.
  Fehlen die Preise bis zur Ladefrist, bleiben die veröffentlichten Werte
  sichtbar und die Diagnose nennt den Grund für die Plansperre.
- Ein übereinstimmender, frischer Plan markiert seine vorgesehenen
  Ladezeiten und die Leistung. Bei einem Teilplan steht die offene Menge
  dabei. Der Plan verwendet derzeit 10 kWh bis zur nächsten Werktagsfrist
  um 07:00 Uhr, die eingestellte Tesla-Preisgrenze und maximal 11 kW
  innerhalb der konfigurierten Anschlussgrenzen.
- Der Hausakku-Vorschlag nimmt das erste zusammenhängende günstige Fenster.
  Er sieht die Rückkehr zum beobachteten Mindest-SoC vor, sobald der Tarif
  die Grenze übersteigt oder die veröffentlichten Preise enden.
  Die Hausakku- und Tesla-Vorschläge werden unabhängig berechnet. Die
  tatsächliche Ladeleistung ergibt sich im ESS-Betrieb.
- Bei `PRICE_GRAPHQL_UNAUTHORIZED` den lokalen Tibber-Bearer-Token prüfen.
  Den Token und rohe HTTP-Antworten privat lassen.
- Die Geräteabnahme erfolgt zusammen am Cerbo. Das Paket wurde lokal mit
  Testdaten geprüft.

Die Dateiprüfsummen stehen in `SHA256SUMS`. Im entpackten Verzeichnis prüft
`sha256sum -c SHA256SUMS` den Inhalt.
