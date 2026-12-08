# ESS Shadow · Paket für Cerbo GX und Home Assistant

In **Preise & Ladeplan** siehst du aktuelle Messwerte, Tibber-Preise, den
Dynamic-ESS-Fahrplan des Cerbo und den Tesla-Vorschlag. Die Hausakku-Regel
mit 80 % steht als theoretischer Vergleich auf einer eigenen Karte. Der
Graph zeigt alle günstigen Fenster und den geschätzten Ladeverlauf.
**Ladepreisgrenzen** und **Tesla-Fallback einstellen** nehmen Preis, Ziel,
Zeitfenster und nutzbare Kapazität entgegen. Die Wallbox und das ESS
laufen mit ihren bestehenden Reglern.

## Node-RED gemeinsam aktualisieren

1. Den aktiven Shadow-Tab und die gesamte Node-RED-Konfiguration samt
   Credentials privat sichern. Beide Session- und beide Preis-Settings-Dateien und vorhandene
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

Im selben Block stehen die anfänglichen Preisgrenzen. Die Startwerte verwenden
EUR/kWh und einen Dezimalpunkt. Nach der Einrichtung änderst du die beiden
Grenzen in Home Assistant unter **Preise & Ladeplan → Ladepreisgrenzen** in
ct/kWh, beispielsweise `30`.

| Feld | Eingabe |
| --- | --- |
| `EV_MAX_PRICE_EUR_PER_KWH` | Tesla-Preisgrenze. `0.30` entspricht 30 ct/kWh. |
| `HOUSE_BATTERY_TARGET_MIN_SOC` | Ziel für den angehobenen Mindest-SoC. Vorgabe `80` Prozent. |
| `HOUSE_BATTERY_MAX_PRICE_EUR_PER_KWH` | Hausakku-Preisgrenze. Bei `null` wartet die Vorschau auf deine Eingabe. |

Den vorhandenen Tibber-Token im **Tibber HTTPS**-Node in das lokale
Bearer-Tokenfeld eintragen. Beide MQTT-Ausgänge nutzen denselben lokalen
Broker. Den vorhandenen Broker samt Zugangsdaten beibehalten. Die vollständige
MQTT-Rechtevorlage für die sechs Einstellungen und den Tesla-SoC steht in
**Node-RED/ESS_SHADOW.md**. Bestehende Preisgrenzen bleiben erhalten. Nach der
ersten Einstellungsänderung liest die alte Flow-Version das neue Journalformat
nicht; für eine Rückkehr die zuvor gesicherten Einstellungsdateien verwenden.

### Modell für die Hausakku-Vorschau

Der Shadow-Flow liest die in Victron eingestellte Akkukapazität in kWh,
das AC-Ladelimit in kW und den Systemwirkungsgrad aus Dynamic ESS. Die
Ladekurve verwendet für Netzladung die von Venus abgeleitete einseitige
Ladeeffizienz. Fehlende Werte lassen sich als reine Rechenwerte im
`LOCAL CONFIG` ergänzen. Positive, bestätigte Werte verwenden.

| Optionaler Rechenwert | Einheit |
| --- | --- |
| `HOUSE_FORECAST_CAPACITY_KWH` | Nutzbare Kapazität in kWh |
| `HOUSE_FORECAST_MAX_AC_CHARGE_KW` | Maximal angenommene AC-Ladeleistung in kW |
| `HOUSE_FORECAST_ONE_WAY_EFFICIENCY` | Lade-Wirkungsgrad als Faktor von 0,75 bis 1 |

Bei `null` gilt der ausgelesene Wert des Cerbo. Die Felder verändern
nur die Simulation. Alle veröffentlichten Intervalle bis zur Hausakku-
Preisgrenze bleiben sichtbar. Die Vorschau belegt die günstigsten davon
bis zum Ziel und zeigt eine mögliche Fehlmenge am Ende des Tarifs.

### Dynamic ESS und optionale VRM-Prognose

Der neue Block **Dynamic ESS · read-only local schedule** liest die fest
zugeordneten lokalen System- und Settings-Pfade von Venus OS. Die bisherigen
13 individuellen Dienstbindungen bleiben erhalten. Die zusätzlichen Custom
Inputs lesen SoC-Ziele und Leistung und sind bereits mit ihren festen Pfaden
konfiguriert. Sie gehören zur mit Venus OS Large gelieferten
Victron-Node-RED-Palette. In **VRM → Dynamic ESS → Schedule** lässt sich beim
gemeinsamen Test die lokal sichtbare Zeitspanne mit dem Portal vergleichen.

Die lokale Ansicht braucht keinen VRM-Token. Wer zusätzlich den
**prognostizierten Netzbezug** im Dashboard und in der Tesla-Vorschau
verwenden möchte, setzt im Prozessumfeld von Node-RED diese zwei Variablen
und startet den Dienst kontrolliert neu:

| Variable | Wert |
| --- | --- |
| `ESS_VRM_SITE_ID` | Numerische Installations-ID in der VRM-Portal-Adresse, nicht die GX-VRM-Portal-ID |
| `ESS_VRM_ACCESS_TOKEN` | Zugriffstoken für ein VRM-Konto mit Leserechten auf dieser Installation |

Den Token außerhalb exportierter Flows und Backups mit Weitergabe speichern.
Der optionale Knoten fragt einmal alle fünf Minuten die Statistik ab, die
auch im VRM-Dashboard verwendet wird. Der Typ `dynamic_ess` wird vom Portal
verwendet und steht nicht in der öffentlichen Typenliste des Stats-Endpunkts.
Ein Fehler oder fehlende Werte lassen den lokalen Fahrplan bestehen. Pro
Tarifintervall mit vollständiger Prognose reserviert die Tesla-Vorschau den
größeren Wert aus erwartetem Netzbezug und statischer Hausreserve, innerhalb
der vorhandenen Phasengrenzen. Netzbezug ist hier die Prognose der gesamten
Anlage. Sie kann auch bereits erwartete Fahrzeugnutzung enthalten.
[Victron zur VRM-Authentifizierung](https://vrm-api-docs.victronenergy.com/)

## Home Assistant aktualisieren

1. `Home-Assistant/config/custom_templates/ess_shadow.jinja` nach
   `/config/custom_templates/ess_shadow.jinja` kopieren. Die Aktion
   `homeassistant.reload_custom_templates` lädt die Vorlage.
2. Die YAML aus `Home-Assistant/ess-shadow-dashboard.yaml` im
   Raw-Konfigurationseditor des ESS-Shadow-Dashboards übernehmen. Bei einem
   angepassten Dashboard die Ansicht `ess-shadow-preise` und die
   gewünschten Karten gezielt ersetzen.
3. Die aktualisierte Paketdatei unter
   `Home-Assistant/config/packages/ess_shadow.yaml` nach `/config/packages/`
   kopieren. Die HA-Konfiguration prüfen und Home Assistant neu starten,
   damit die MQTT-Eingabefelder angelegt werden. Bei der Ersteinrichtung
   das Paket nach **Home-Assistant/README.md** einbinden.

### Graph ergänzen

Die JavaScript-Datei aus `Home-Assistant/config/www` nach `/config/www`
kopieren. In den Dashboard-Ressourcen einmal
`/local/ess-charge-forecast.js?v=1` als **JavaScript-Modul** hinterlegen.
Anschließend im Reiter **Preise & Ladeplan** eine manuelle Karte anlegen
und `Home-Assistant/ess-shadow-chart-card.yaml` einfügen. Ein bestehendes
`www`-Verzeichnis braucht dafür keinen Neustart. Den Browser nach dem
Hinzufügen der Ressource neu laden.
[Home Assistant zur Ressourcenregistrierung](https://contributors.home-assistant.io/frontend/custom-ui/resources/)

## Tesla-Ladestand und Ausweichvorschau einrichten

1. Den Tesla mit dem WLAN verbinden, damit er am Stellplatz Internet hat.
   In Home Assistant die offizielle [Tesla-Fleet-Integration](https://www.home-assistant.io/integrations/tesla_fleet/)
   einrichten. Benötigt wird der Zugriff auf die Fahrzeuginformationen; dieses
   Paket verwendet weder Standort noch Fahrzeugbefehle. Erst prüfen, ob der
   richtige Tesla mit der Entität **Battery level** erscheint.
2. Die automatische Bridge in **Home-Assistant/config/custom_components**
   nach `/config/custom_components` kopieren und nach deren Anleitung
   konfigurieren. Sie liest die bestehenden Fleet-Daten aus Home Assistant
   und sendet den Fahrzeugwert mit dessen ursprünglicher Messzeit per MQTT.
   Sie stellt keine eigene Anfrage an Tesla und weckt das Auto nicht.
3. Optional erlaubt **Home-Assistant/config/packages/tesla_soc_bridge.example.yaml**
   die einmalige manuelle Meldung eines gerade in der Tesla-App abgelesenen
   Ladestands über die gleichnamige Karte.
4. In **Preise & Ladeplan → Tesla-Fallback einstellen** das Ziel (Vorgabe 50 %),
   die Frist ab Anstecken (Vorgabe 6 h) und die bekannte nutzbare
   Akkukapazität wählen und die Vorschau aktivieren. Bei einem Neustart
   mit bereits verbundenem Auto ist der Zeitpunkt unbekannt; erst ein vom
   Flow beobachteter Wechsel von abgesteckt zu angesteckt erfasst die Frist.

Aus Ziel und aktuellem Tesla-SoC schätzt der Flow die nötige Netzenergie
mit 90 % Ladewirkungsgrad. Er belegt zuerst die günstigsten Slots und
verwendet oberhalb des Wunschpreises nur die noch fehlende Menge, ohne zweite
Preisgrenze. Fehlen veröffentlichte Preise, frische Fahrzeugdaten oder genug
Ladeleistung, zeigt die Karte den Grund bzw. die fehlende Energiemenge.
Die Tabelle markiert Fenster über dem Wunschpreis und zeigt mögliche
Überschneidungen mit Dynamic ESS. Die Auswahl bleibt eine Vorschau.

## Bei der ersten Beobachtung

- **Preise & Ladeplan** zeigt veröffentlichte Preise für heute und morgen.
  Fehlen die Preise bis zur Ladefrist, bleiben die veröffentlichten Werte
  sichtbar und die Diagnose nennt den Grund für die Plansperre.
- Ein übereinstimmender, frischer Plan markiert seine vorgesehenen
  Ladezeiten und die Leistung. Bei einem Teilplan steht die offene Menge
  dabei. Der Plan verwendet derzeit 10 kWh bis zur nächsten Werktagsfrist
  um 07:00 Uhr, die eingestellte Tesla-Preisgrenze und maximal 11 kW
  innerhalb der konfigurierten Anschlussgrenzen.
- Bei Dynamic ESS im Modus Auto stehen die verfügbaren SoC-Ziele und
  der Zeitbereich des lokalen Fahrplans im Dashboard. In der separaten
  Vergleichskarte stehen Anhebung und Rückkehr zum beobachteten Mindest-SoC
  nach der theoretischen Preisregel. Die tatsächliche Leistung steht bei den
  Messwerten.
- Bei `PRICE_GRAPHQL_UNAUTHORIZED` den lokalen Tibber-Bearer-Token prüfen.
  Den Token und rohe HTTP-Antworten privat lassen.
- Die Geräteabnahme erfolgt zusammen am Cerbo. Das Paket wurde lokal mit
  Testdaten geprüft.

Die Dateiprüfsummen stehen in `SHA256SUMS`. Im entpackten Verzeichnis prüft
`sha256sum -c SHA256SUMS` den Inhalt.
