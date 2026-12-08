# Cerbo ESS + EV: passiver Shadow-Betrieb

Diese Anleitung gehört ausschließlich zu [flows-ess-shadow.json](flows-ess-shadow.json).
Der Tab `Cerbo ESS + EV shadow (READ ONLY)` beobachtet die Anlage, berechnet einen
Zukunftsplan und veröffentlicht bereinigte Anzeigedaten. Er enthält **null
Hardware-Writer** und null `victron-output-*`. MQTT-Eingänge nehmen ausschließlich
die sechs Einstellungen und die Tesla-Ladestandstelemetrie von Home Assistant an.
Ein Anstecken verändert weder ESS noch EVCS. Auch ein `PLAN_VALID` führt keine
Ladung aus. Home Assistant zeigt die Vorschau, Preisgrenzen und den getrennten Tesla-Fallback.

**Dynamic ESS darf während dieses Shadow-Betriebs aktiv bleiben.** Bestehende
Regler behalten die Kontrolle und können unabhängig vom Shadow-Plan laden;
der Plan meldet `control_owner: EXTERNAL_OR_NONE`.
Keine ESS-/EVCS-Einstellung, kein Betriebsmodus und keine Stromgrenze wird für
diese Beobachtung geändert. [flows-cerbo-test.json](flows-cerbo-test.json) ist ein
separater Test und wird hier weder importiert noch als Ersatz verwendet. Auch
`flows.json` wird für diesen Ablauf nicht importiert oder zusätzlich aktiviert.

Der Betreiber hat am 07.11.2026 am alten deployten Stand `cb88e4d` passive
MQTT-/HA-Verbindung und frische Telemetrie beobachtet. Der hier beschriebene
neue Build ist nur lokal geprüft, nicht installiert oder am Gerät abgenommen.
Die aktuelle Übergabe mit Nachweisen und offenen Prüfungen ist
[TEST_RUN_2026-11-07.md](TEST_RUN_2026-11-07.md). Die drei- bis siebentägige
Abnahme am Ende bleibt vom Betreiber auszufüllen.

## 1. Zugang, Geheimnisse und Anlagenbasis vorbereiten

1. Venus OS Large mit Node-RED und der mitgelieferten offiziellen Victron-Palette
   verwenden; benötigt werden nur Core- und Victron-Eingangs-Nodes. Cerbo-Uhrzeit
   prüfen; die Planung verwendet `Europe/Berlin` einschließlich Sommerzeit.
   Ausgehendes HTTPS zu Tibber und eine Verbindung zum lokalen MQTT-Broker müssen
   möglich sein. Keine Live-Verbindung wird durch den lokalen Release-Build geöffnet.
2. Den bereits neu erzeugten Tibber-Token privat im Passwortspeicher und lokalen
   HTTP-Credential belassen. Ein Upgrade verlangt keine erneute Rotation eines
   bereits privaten neuen Tokens. Bei tatsächlicher Offenlegung ist dessen
   Widerruf/Rotation separat erforderlich; legitime Verbraucher dann koordiniert
   umstellen. Keine Tokenwerte in Tickets, Git, Screenshots, Function-Nodes,
   Debug oder MQTT kopieren.
3. Den Node-RED-Adminzugang vor Deployment absichern: ausschließlich über das
   vertrauenswürdige LAN oder VPN erreichbar, keine öffentliche Portfreigabe;
   authentifizierter Editor/Adminzugang mit eigenem starken Passwort und HTTPS.
   Bei einem vorgeschalteten Zugangsschutz sicherstellen, dass auch Admin-API und
   WebSocket-Zugang geschützt sind. In einer abgemeldeten Sitzung prüfen, dass
   weder Editor noch Admin-API ohne Anmeldung zugänglich sind. Vom öffentlichen
   Netz darf der Endpunkt nicht erreichbar sein. Solange das nicht gilt, stoppen.
4. Einen eigenen MQTT-Benutzer für den Cerbo und einen getrennten Benutzer für
   HA/Monitoring vorbereiten; die ACLs stehen in Abschnitt 3. Auch MQTT-Zugangsdaten
   bleiben ausschließlich in lokalen Credential-Dialogen. Bei ungeschütztem Netz
   TLS mit geprüfter Broker-Zertifikatskette verwenden; Port und TLS-Einstellung
   passend zum eigenen Broker wählen. Der Export enthält nur leere Zugangsfelder
   und als Ausgangswert Port `1883`, keine gesicherte Broker-Konfiguration.
5. Die sechs Anlagenwerte aus Abschnitt 5 anhand der realen Installation ermitteln.
   Fehlende Werte nicht schätzen. Diese statischen Reserven sind konservative
   Planannahmen, kein Nachweis freier Leistung für eine spätere Ausführung.

## 2. Privates Backup und Ausgangszustand

1. Im Node-RED-Menü **Export → all flows** wählen und alle vorhandenen Flows als
   privates Backup speichern; Datum und laufende Version notieren.
2. Zusätzlich das Node-RED-Benutzerverzeichnis
   `/data/home/nodered/.node-red/` mit Einstellungen, `settings.js`, vorhandenen
   Credential-Dateien und versteckten `.config.*.json` über das vorhandene private
   Backup-Verfahren sichern. Ein Editor-Export allein sichert keine vollständigen
   Credentials. Wiederherstellungsort und gesicherten Zugriff prüfen. Backups
   können Geheimnisse enthalten und gehören nicht ins Repository.
3. Bereits vorhandene `ess-shadow-session-a.json` und
   `ess-shadow-session-b.json` in diesem Verzeichnis gemeinsam sichern und erhalten.
   Vor einem Abgleich außerdem alle vorhandenen `ess-shadow-session-recovery-*.json`
   privat sichern; genauer Ablauf und unabhängiges Backup in [SHADOW_RECOVERY.md](SHADOW_RECOVERY.md).
   Der Flow liest beim Start beide Slots, schreibt Änderungen in den inaktiven
   Slot und akzeptiert sie erst nach geschlossenem Schreiben und bytegenauem
   Rücklesen. Nicht löschen oder editieren, um `SESSION_LEDGER_INVALID` zu umgehen.
   Beim ersten Einsatz sind beide fehlenden Slots zulässig; fehlender Schreibzugriff
   oder bereits ein beschädigter Geschwister-Slot sind es nicht. Ein älterer
   lesbarer Slot beweist keine aktuelle Bilanz. Genügend freien `/data`-Speicher und
   Schreibrecht des Node-RED-Benutzers auf sein Benutzerverzeichnis prüfen.
4. In der Cerbo-Oberfläche die ESS-/Dynamic-ESS-Konfiguration, Mindest-SoC sowie
   EVCS-Modus und Stromgrenzen privat dokumentieren. Aktive externe Regler notieren.
   Das ist die Vergleichsbasis nach der Beobachtung; keine Werte für den Shadow-Tab
   umstellen. Andere bestehende Flows bleiben außerhalb dieses Imports.

## 3. MQTT-Rechte vor dem Import einrichten

Der Cerbo publiziert Telemetrie und bestätigte Ladeeinstellungen. Er abonniert
die sechs Einstellungs-Topics und das Tesla-SoC-Topic. HA darf diese Werte
publizieren und die Anzeige-Topics lesen. Folgendes ist eine konkrete
Mosquitto-ACL-Vorlage; die Benutzernamen lokal passend zuordnen:

```text
user ess_shadow_cerbo
topic read ess_control/cerbo/settings/ev_max_price_ct_per_kwh/set
topic read ess_control/cerbo/settings/house_battery_max_price_ct_per_kwh/set
topic read ess_control/cerbo/settings/ev_fallback_enabled/set
topic read ess_control/cerbo/settings/ev_fallback_hours/set
topic read ess_control/cerbo/settings/ev_fallback_target_soc/set
topic read ess_control/cerbo/settings/ev_fallback_usable_capacity_kwh/set
topic read ess_control/cerbo/telemetry/tesla_soc
topic read ess_control/cerbo/preview/tesla/replan
topic read ess_control/cerbo/preview/tesla/soc/response
topic write ess_control/cerbo/settings/state
topic write ess_control/cerbo/status
topic write ess_control/cerbo/plan
topic write ess_control/cerbo/event
topic write ess_control/cerbo/availability
topic write homeassistant/binary_sensor/ess_control_cerbo_ev_connected/config
topic write homeassistant/sensor/ess_control_cerbo_plan_status/config
topic write homeassistant/sensor/ess_control_cerbo_ev_power/config
topic write homeassistant/sensor/ess_control_cerbo_ev_session_energy/config
topic write homeassistant/sensor/ess_control_cerbo_battery_soc/config
topic write homeassistant/sensor/ess_control_cerbo_min_soc/config
topic write homeassistant/sensor/ess_control_cerbo_current_price/config
topic write homeassistant/sensor/ess_control_cerbo_next_start/config
topic write homeassistant/sensor/ess_control_cerbo_next_end/config
topic write homeassistant/sensor/ess_control_cerbo_missing_kwh/config
topic write homeassistant/sensor/ess_control_cerbo_future_cycles/config

user ess_shadow_display
topic write ess_control/cerbo/settings/ev_max_price_ct_per_kwh/set
topic write ess_control/cerbo/settings/house_battery_max_price_ct_per_kwh/set
topic write ess_control/cerbo/settings/ev_fallback_enabled/set
topic write ess_control/cerbo/settings/ev_fallback_hours/set
topic write ess_control/cerbo/settings/ev_fallback_target_soc/set
topic write ess_control/cerbo/settings/ev_fallback_usable_capacity_kwh/set
topic write ess_control/cerbo/telemetry/tesla_soc
topic write ess_control/cerbo/preview/tesla/replan
topic write ess_control/cerbo/preview/tesla/soc/response
topic read ess_control/cerbo/settings/state
topic read ess_control/cerbo/status
topic read ess_control/cerbo/plan
topic read ess_control/cerbo/event
topic read ess_control/cerbo/availability
topic read homeassistant/binary_sensor/ess_control_cerbo_ev_connected/config
topic read homeassistant/sensor/ess_control_cerbo_plan_status/config
topic read homeassistant/sensor/ess_control_cerbo_ev_power/config
topic read homeassistant/sensor/ess_control_cerbo_ev_session_energy/config
topic read homeassistant/sensor/ess_control_cerbo_battery_soc/config
topic read homeassistant/sensor/ess_control_cerbo_min_soc/config
topic read homeassistant/sensor/ess_control_cerbo_current_price/config
topic read homeassistant/sensor/ess_control_cerbo_next_start/config
topic read homeassistant/sensor/ess_control_cerbo_next_end/config
topic read homeassistant/sensor/ess_control_cerbo_missing_kwh/config
topic read homeassistant/sensor/ess_control_cerbo_future_cycles/config
```

Brokerseitig für diese Konten alles andere verweigern. Über die effektive
Broker-Konfiguration/ACL-Prüfung auf diese Topics begrenzen. Weitere MQTT-Funktionen
der bestehenden HA-Installation beim Anpassen ihrer Konten berücksichtigen.

Für ein dediziertes HA-Konto mit ausschließlich den oben genannten Rechten in
der MQTT-Integrations-Rekonfiguration auch die standardmäßigen **Birth- und Will-Veröffentlichungen
deaktivieren**; sonst passt die HA-Konfiguration nicht zu diesen Rechten.
Das ist eine Installationseinstellung gemäß der
[offiziellen HA-MQTT-Dokumentation](https://www.home-assistant.io/integrations/mqtt/).
Eine bereits gemeinsam genutzte HA-MQTT-Verbindung nicht blind auf dieses Konto
umstellen oder deren Birth/Will abschalten: Andere Integrationen können darauf
angewiesen sein. Erst Konten, Rechte und Liveness-Nutzung mit dem Betreiber
abstimmen; bis dahin bleibt diese HA-Anbindung offen. Effektive ACLs wurden
hier nicht am Broker geprüft.

Alle Veröffentlichungen verwenden QoS 1. Die elf Discovery-Konfigurationen unter
`homeassistant/.../config` sind retained. `ess_control/cerbo/availability` ist
retained: `online` als Veröffentlichung beim Boot/Broker-Reconnect, `offline` als Broker-LWT bei
Verbindungsverlust und als Close-Nachricht beim regulären Verbindungsende.
Ein Boot-Publish ist keine Broker-Bestätigung. Ein beobachteter Broker-Reconnect
veröffentlicht alle elf Discovery-Definitionen erneut; doppelte Connected-
Statusmeldungen erzeugen keine Wiederholung. Status (normal höchstens alle
10 Sekunden, einmal sofort beim Wechsel zu ungültig), Plan (bei Änderung, vor Ablauf der zuletzt
veröffentlichten Gültigkeit und spätestens alle 60 Sekunden)
und Events sind **nicht retained**. Ein alter Plan darf nach einem Neustart nicht
als aktuelle Entscheidung erscheinen. Discovery bleibt beim Broker erhalten;
Status-Entitäten laufen nach 30 Sekunden, Zukunftszyklen nach 180 Sekunden ohne
Nachricht ab. Bei einem HA-Neustart auf die nächste periodische Publikation warten.

## 4. Nur das Shadow-Artefakt importieren und alle Eingänge wählen

1. Lokal im Checkout mit Node.js 22 den Release-Build prüfen:

   ```bash
   node --version # Node.js 22 auf PATH
   npm run verify
   sha256sum flows.json flows-cerbo-test.json flows-ess-shadow.json
   ```

   Die eingefrorenen Hashes müssen sein:
   `90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db`
   für `flows.json` und
   `86285b6c833414a7a4d951db6fc7e8d4b81988b78724543b71ea47549d2c6515`
   für `flows-cerbo-test.json` und
   `00a9a9e54884d7fd085e56b5cbb0ad094227961155bfff8de430834eb5269bac`
   für `flows-ess-shadow.json`. Der Build erzeugt beide separaten Artefakte; zum
   Cerbo übertragen wird hier ausschließlich `flows-ess-shadow.json`.
2. Den abgesicherten lokalen Node-RED-Editor anmelden. **Import → select a file**
   öffnen, exakt `flows-ess-shadow.json` wählen und als neuen Flow importieren.
   Genau eine Instanz des Tabs `Cerbo ESS + EV shadow (READ ONLY)` verwenden.
   Bei einem schon vorhandenen Shadow-Tab zuerst dessen Zustand/Backup klären,
   keine zweite Instanz mit demselben Session-Ledger starten. **Nicht die gesamte
   Runtime-Datei `flows.json` ersetzen.** Vorhandene konfigurierte/deaktivierte
   Tabs und Credentials erhalten. Auch einen deaktivierten alten Shadow-Tab nicht
   blind durch Zweitimport ersetzen. Wenn die Zuordnung und der Erhalt in der
   tatsächlichen Oberfläche nicht sicher nachweisbar sind, stoppen und den Upgrade
   mit dem Betreiber koordinieren. Noch nicht deployen.
   Beim Upgrade die bestehenden lokalen Services, Credentials, Anlagenwerte und
   deaktivierten Tabs anhand des privaten Backups erhalten und einzeln zuordnen.
   Die neuen rollenbezogenen Status-/Catch-Adapter vertragen importbedingt neu
   vergebene Node-IDs; das ersetzt keine Prüfung des installierten Graphen.
3. Alle folgenden Eingangs-Nodes einzeln öffnen und im Service-Auswahlfeld den
   realen lokalen Dienst wählen. Leer bedeutet absichtlich unkonfiguriert. Alle
   elf EVCS-Eingänge müssen dieselbe beabsichtigte Ladestation beobachten; keinen
   Service-Identifier in Function-Code oder Repository übernehmen.

   | Node-Name | Lokaler Dienst | Exakter Lesepfad | Einheit |
   | --- | --- | --- | --- |
   | `SELECT SERVICE: soc` | System | `/Dc/Battery/Soc` | % |
   | `SELECT SERVICE: minSoc` | ESS | `/Settings/CGwacs/BatteryLife/MinimumSocLimit` | % |
   | `SELECT SERVICE: evStatus` | EV charger | `/Status` | Statuscode |
   | `SELECT SERVICE: evMode` | EV charger | `/Mode` | Moduscode |
   | `SELECT SERVICE: evSetCurrent` | EV charger | `/SetCurrent` | A |
   | `SELECT SERVICE: evMaxCurrent` | EV charger | `/MaxCurrent` | A |
   | `SELECT SERVICE: evCurrent` | EV charger | `/Current` | A |
   | `SELECT SERVICE: evPower` | EV charger | `/Ac/Power` | W |
   | `SELECT SERVICE: evL1Power` | EV charger | `/Ac/L1/Power` | W |
   | `SELECT SERVICE: evL2Power` | EV charger | `/Ac/L2/Power` | W |
   | `SELECT SERVICE: evL3Power` | EV charger | `/Ac/L3/Power` | W |
   | `SELECT SERVICE: evSessionEnergy` | EV charger | `/Session/Energy` | kWh |
   | `SELECT SERVICE: evSessionTime` | EV charger | `/Session/Time` | s |

   `/SetCurrent` und `/MaxCurrent` sind hier ausschließlich **Eingänge zum Lesen**.
   Die erzeugten Nodes melden auch unveränderte Werte (`onlyChanges: false`).
   Im Betrieb müssen alle 13 Werte spätestens nach 30 Sekunden erneuert sein;
   fehlende Pflichtpfade oder unplausible Werte werden nicht ersetzt.

## 5. Lokale Werte und Credentials konfigurieren

1. Im Function-Node `LOCAL CONFIG: non-secret site limits` das Objekt `local`
   mit den sechs geprüften Anlagenwerten und den anfänglichen Preisgrenzen
   ausfüllen. Die Startwerte verwenden EUR/kWh mit Dezimalpunkt.

   | Lokaler Wert | Bedeutung und gültige Form |
   | --- | --- |
   | `EV_PHASES` | Tatsächlich verwendete Phasenanzahl, genau `1` oder `3`. |
   | `EV_PHASE_INDEXES` | Array mit genau so vielen eindeutigen Phasenindizes; `0=L1`, `1=L2`, `2=L3`. Dreiphasig `[0, 1, 2]`; einphasig nur der tatsächlich angeschlossene Index. |
   | `GRID_CONNECTION_LIMIT_KW` | Geprüfte Gesamtanschlussgrenze in kW, positiv. |
   | `GRID_RESERVE_KW` | Konservative Gesamtreserve für Hauslast/weitere Verbraucher in kW; mindestens `0`, kleiner als die Gesamtgrenze. |
   | `GRID_PHASE_LIMIT_A` | Array der drei realen Phasengrenzen `[L1, L2, L3]` in A, alle positiv. |
   | `EV_MAX_PRICE_EUR_PER_KWH` | Einstellbare Tesla-Preisgrenze, Vorgabe 0,30 EUR/kWh. |
   | `HOUSE_BATTERY_TARGET_MIN_SOC` | Ziel für die Mindest-SoC-Vorschau, Vorgabe 80 %. |
   | `HOUSE_BATTERY_MAX_PRICE_EUR_PER_KWH` | Separate Preisgrenze für den Hausakku in EUR/kWh. `null` lässt die Vorschau auf die Eingabe warten. |
   | `GRID_PHASE_RESERVE_A` | Array der drei konservativen Reserven `[L1, L2, L3]` in A; je mindestens `0` und kleiner als die zugehörige Grenze. |

   Danach die Preisgrenzen in Home Assistant unter **Preise & Ladeplan →
   Ladepreisgrenzen** ändern. Dort wird in ct/kWh eingegeben. Node-RED bestätigt
   den Wert erst nach dem Speichern und exakten Rücklesen. Die Preisdateien
   `ess-shadow-price-settings-a.json` und `ess-shadow-price-settings-b.json`
   im Node-RED-Benutzerverzeichnis erhalten. Gespeicherte Werte haben Vorrang
   vor den lokalen Startwerten. Bei einem Speicherfehler werden die
   Preis-Eingabefelder und die betroffenen Vorschläge gesperrt.

   Gesamt- und Phasenlimit begrenzen den Plan gemeinsam. Ohne ausreichenden
   Headroom für mindestens 6 A je genutzter Phase gibt es keinen Zyklus; bei
   drei Phasen sind das rund 4,14 kW. Geplant wird ganzzahlig bis maximal
   `min(16 A, EVCS-Maximalstrom, Anlagenlimit)` und höchstens 11 kW.
   Ein unbekannter Wert bleibt ungültig, statt durch einen Beispielwert ersetzt
   zu werden. Keine Reserven reduzieren, um einen gewünschten Plan zu erzwingen.
   Auch eine geprüfte Reserve von `0` ist nur eine statische Planannahme, keine
   dynamische Lastregelung oder Freigabe der realen Anschlussleistung.
2. Den HTTP-Request-Node `Tibber HTTPS: configure local HTTP credential` öffnen.
   URL `https://api.tibber.com/v1-beta/gql`, Methode POST und Bearer-Authentifizierung
   beibehalten. Den **neuen Token nur in das lokale Bearer-Credential-Feld** dieses
   Nodes eintragen, ohne einen eigenen Authorization-Header zu bauen. In keinem
   Function-Node stehen Tokens. Die Query enthält keine Home-ID; der aktuelle
   Normalisierer verlangt genau ein Tibber-Home. Mehrere Homes ergeben ungültige
   Preise und sind kein Anlass, IDs in den Flow einzufügen.
3. In beiden MQTT-Ausgängen denselben Broker-Konfigurations-Node
   `LOCAL publish-only broker` öffnen. Host, Port, gegebenenfalls TLS und eine
   eindeutige Client-ID lokal setzen. Benutzer/Passwort des Cerbo-Publish-Kontos
   ausschließlich im Credential-Bereich speichern. LWT und Close-Nachricht auf
   `ess_control/cerbo/availability`, `offline`, QoS 1, retained beibehalten.
4. Vor Deployment den neuen Tab kontrollieren: alle 13 Servicefelder gewählt,
   Standortwerte und Preisgrenzen geprüft, Credentials lokal gespeichert, keine zusätzlichen Nodes
   oder Leitungen. Er enthält null Victron-Ausgänge und keinerlei
   Hardware-Writer. Die MQTT-Eingänge folgen der Liste in Abschnitt 3. Einen lokal konfigurierten Export mit
   Servicekennungen nicht veröffentlichen; Credentials und private Backups bleiben
   lokal. Für Weitergabe ausschließlich das unkonfigurierte Build-Artefakt nehmen.

## 6. Deployen und Zustände prüfen

1. Mit der Deployment-Auswahl für geänderte Flows nur den beabsichtigten Shadow-Tab
   deployen; unbeabsichtigt geänderte bestehende Flows vorher verwerfen. Kein
   ARM, kein Hardwaretest und keine Änderung an ESS/EVCS gehören zu diesem Ablauf.
2. Nach etwa 0,5 Sekunden beginnt der Boot mit beiden Session-Slots. Vor Abschluss
   der beiden Lesevorgänge gibt es noch keine Veröffentlichung. Danach werden
   gültige Session-Änderungen erst nach exaktem Readback verwendet. Bei einem
   unlesbaren/ungültigen Ledger bleibt der Plan ungültig. Broker-Reconnect kann
   dennoch Discovery publizieren; sichtbare Entitäten beweisen keine gültige Bilanz.
3. HTTP-Abfrage alle 300 Sekunden, Preisalter höchstens 600 Sekunden; Status-Takt
   10 Sekunden und Plan-Takt 60 Sekunden prüfen. Debug zeigt nur feste bereinigte
   Ereigniscodes und Plan-IDs. Keine Debug-Nodes an HTTP-Antworten, rohe Messages,
   Fehlerobjekte oder Credential-Envelopes anschließen.
4. Alle 13 Messwerte mit der Cerbo-Anzeige vergleichen. Preise müssen lückenlos
   vom aktuellen Intervall bis zur nächsten Werktagsdeadline 07:00 Uhr Berlin
   reichen. Fehlende `tomorrow`-Daten, Wochenendhorizonte außerhalb der verfügbaren
   Preise, Datenlücken, falsche Home-Anzahl und veraltete Werte sind erwartbare
   Gründe für `PLAN_INVALID`; keine Slots extrapolieren oder Schutzgrenzen lockern.

   `tariff_reason` diagnostiziert den Tarif unabhängig vom sessiondominierten
   `reason`. `PRICE_HORIZON_INCOMPLETE` erlaubt bei sonst gültiger, frischer
   Antwort die Anzeige des aktuellen Preises und der veröffentlichten kommenden
   Intervalle. Der Ladeplan braucht Preise bis zur nächsten Werktagsdeadline.
   Samstag-/Sonntagspreise können Montag 07:00 Berlin noch nicht abdecken.
   Das zusätzliche Feld `price_horizon` auf `status` enthält den ersten
   kommenden Start, das Intervallraster (15 oder 60 Minuten), die Preise in
   EUR/kWh und die Gültigkeitsgrenze. Die HA-Ansicht filtert die Werte nach
   Berliner Kalendertagen.
   `PRICE_HTTP_UNAUTHORIZED` (401/403) und `PRICE_GRAPHQL_UNAUTHORIZED`
   (erkannter Tibber-Zugangsfehler bei HTTP 200) verweisen auf den lokalen
   Token. `PRICE_HTTP_ERROR`, `PRICE_JSON_INVALID` und `PRICE_TRANSPORT_ERROR`
   sind weitere feste Diagnosecodes. Rohantworten bleiben lokal.
   `status.availability: offline` ist die bisherige Plan-/Dateneignung, kein
   Beweis eines getrennten Brokers. `telemetry_availability` beschreibt frische
   Messwerte; das separate Topic `ess_control/cerbo/availability` beschreibt
   Prozess-/MQTT-Verfügbarkeit. Nach abgeschlossenen Boot-Leseversuchen bleibt
   der Status mit frischen Preisen und Telemetrie auch bei defektem Journal
   verfügbar, während `SESSION_LEDGER_INVALID` Planung und Buchung sperrt.
   `plan_id` erlaubt HA den Abgleich der Planinhalte über beide Topics.

   | Zustand | Bedeutung und Beobachtung |
   | --- | --- |
   | `PLAN_VALID` | Vollständiger gültiger Plan für die verbleibende Zielenergie; `EV_ABSENT` hat keine Zyklen, `EV_TARGET_SATISFIED` benötigt keine weitere Energie. Das bedeutet keine Ausführungsfreigabe. |
   | `PLAN_PARTIAL` | Gültige günstige Intervalle reichen nur für einen Teil; `missing_kwh` und `INSUFFICIENT_CHEAP_ENERGY` dokumentieren. Der separate, optionale Tesla-Fallback kann Intervalle oberhalb des Wunschpreises zeigen. |
   | `PLAN_INFEASIBLE` | Zum Beispiel `NO_CHEAP_SLOTS`, `INSUFFICIENT_HEADROOM`, `EV_NOT_ACCEPTING_CHARGE` oder blockierter/wechselnder EVCS-Zustand. Keine Zyklen erzwingen. |
   | `PLAN_INVALID` | Konfiguration, Zeit, Pflichttelemetrie, Tarif oder Session-Ledger fehlen/sind unzuverlässig. Festen `reason` prüfen, Ursache lokal beheben und bis dahin keinen nutzbaren Plan annehmen. |

   Elektrotechnische Fehler/Reservestatus der EVCS sind ungültig; RFID-Warten,
   niedriger SoC und Start-/Stopp-/Phasenwechselzustände sind nicht planbar.
   `valid_until` ist eine kurze Gültigkeitsgrenze und kein Startkommando.
   Der Plan wird aus aktuellen Eingaben fortlaufend neu berechnet.

## 7. Home Assistant als reine Anzeige

Das [native Dashboard](home-assistant/README.md) zeigt Status, Ladeplanung, Verlauf und veröffentlichte Strompreise.

Die elf vorhandenen Discovery-Entitäten teilen im neuen Build das Softwaregerät
`Cerbo ESS + EV Shadow` (`ess_control_cerbo_shadow`, Hersteller `ESS_control`,
Modell `Passive ESS/EV planner`). Unique-IDs und Topics bleiben erhalten;
die tatsächliche Gruppierung in der installierten HA-Oberfläche ist noch zu prüfen.

1. Die MQTT-Integration mit dem getrennten Subscribe-Konto und dem bestehenden
   Discovery-Präfix `homeassistant` verbinden. Elf Anzeige-Entitäten müssen
   erscheinen: Verbindung, Planstatus, EV-Leistung, Session-Energie, Batterie-SoC,
   Mindest-SoC, aktueller Preis, nächster Start, nächstes Ende, fehlende kWh und
   Zukunftszyklen. Keine Automation, Schaltfläche oder MQTT-Publish-Aktion zum
   Cerbo anlegen. Die oben beschriebene ACL soll den Rückkanal sperren; ihre
   tatsächliche Wirksamkeit ist vor Ort zu prüfen. Birth/Will und eine eventuell
   gemeinsam genutzte MQTT-Integration zuvor wie in Abschnitt 3 klären.
2. Die durch Discovery mit Unique-ID `ess_control_cerbo_future_cycles` angelegte
   Entität in den HA-Entitätseinstellungen lokal auf
   **`sensor.ess_control_future_cycles`** benennen; den anfänglichen Entity-Namen
   nicht voraussetzen. Ihre Zustandsquelle und JSON-Attribute kommen vom
   nicht retained Topic `ess_control/cerbo/plan`. Das Attribut `cycles` enthält die
   vollständige Liste, nicht nur den ersten Termin.
3. In einem Dashboard eine **Markdown-Karte** mit diesem rein lesenden Inhalt
   anlegen. Die Ausgabe enthält Start, Ende, Preis, Strom und geplante kWh für
   alle Zyklen. Die Zeitangaben werden in der lokalen HA-Zeitzone angezeigt;
   HA dafür ebenfalls auf `Europe/Berlin` konfigurieren.

   ```yaml
   type: markdown
   title: ESS/EV Shadow – Zukunftszyklen
   content: |-
     {% set entity = 'sensor.ess_control_future_cycles' %}
     {% set until = as_timestamp(state_attr(entity, 'valid_until'), 0) %}
     {% set usable = states(entity) in ['PLAN_VALID', 'PLAN_PARTIAL'] and until > as_timestamp(now()) %}
     {% set cycles = (state_attr(entity, 'cycles') or []) if usable else [] %}
     **Status:** {{ states(entity) }}
     **Grund:** {{ state_attr(entity, 'reason') or 'keine aktuellen Daten' }}
     **Gültig bis:** {{ state_attr(entity, 'valid_until') or '—' }}

     | Start | Ende | Preis EUR/kWh | Strom A | Geplant kWh |
     | :--- | :--- | ---: | ---: | ---: |
     {% for cycle in cycles %}
     | {{ as_local(as_datetime(cycle.start)).strftime('%d.%m. %H:%M') }} | {{ as_local(as_datetime(cycle.end)).strftime('%d.%m. %H:%M') }} | {{ cycle.price_eur_per_kwh }} | {{ cycle.current_a }} | {{ cycle.energy_kwh }} |
     {% else %}
     | {{ 'Keine aktuellen Zyklen' if usable else 'Kein aktueller nutzbarer Plan' }} | — | — | — | — |
     {% endfor %}
   ```

   Nach HA-Neustart höchstens den nächsten 60-Sekunden-Plantakt abwarten.
   Bei `unavailable`/`unknown`, überschrittenem `valid_until` oder fehlenden
   aktuellen Nachrichten sind eventuell noch sichtbare Attribute historische
   Anzeige, kein gültiger Plan. Die Karte löst keinerlei Aktion aus.

## 8. Beobachten, abbrechen und wieder aufnehmen

Den Shadow-Tab **drei bis sieben Tage** im normalen Anlagenbetrieb beobachten.
Täglich Datum, `window_id`, Deadline, `status`, `reason`, `plan_id`,
`delivered_kwh`, `planned_kwh`, `missing_kwh`, Preis-/Telemetriealter und die
Zukunftszyklen privat dokumentieren. Normale An-/Absteckvorgänge und vorhandene
Ladevorgänge nur beobachten; kein zusätzlicher Hardwaretest gehört zur Abnahme.

Das Ziel beträgt 10 kWh **pro Mobilitätsperiode** bis zur nächsten Werktagsdeadline
07:00 Berlin. Bereits beobachtete Energie derselben Periode wird abgezogen;
erneutes Anstecken vor derselben Deadline erzeugt kein zweites Ziel. Erst ab
Beginn der Beobachtung erfassbare Energie nicht mit unbekannter Vorgeschichte
verwechseln. Bei einem natürlichen Replug/Neustart Bilanz und mögliche Sperren
dokumentieren. Das Ledger über Deployments hinweg nicht löschen.

Dieses lokal geprüfte Release verwendet für die lokalen Session-Slots
**Schema 2**. Es speichert zusätzlich den ermittelten Sessionbeginn und die
beobachtete Trennungszeit. Schema 1 und unbekannte Versionen werden ohne
automatische Migration als ungültig behandelt: Ohne diese Zeitinformationen
lässt sich ein Sitzungswechsel nicht sicher rekonstruieren. Vorhandene alte
Test-Slots sichern und die Bilanz klären; sie nicht zum Erzwingen eines gültigen
Plans löschen oder umschreiben. Die MQTT-Anzeigeschemas bleiben bei Version 1.

Schema 2 erlaubt jetzt bei verbundenem Nullzähler `lastSessionStartMs: null`
mit `lastSessionEnergyKwh: 0`: unbekannte Identität wird nicht als erfundener
Zeitanker gespeichert. Ältere Builds können diese Erweiterung nicht lesen;
**kein blindes Rollback** auf einen alten Flow mit diesen Slots. Beide Dateien
vor einem Versionswechsel privat sichern und erhalten.

Verbindungsereignisse bleiben auch während Datei-I/O erhalten. Ein Replug braucht
einen festen neuen Zeitanker nach beobachteter Trennung, einen unabhängigen
Zählerreset (kleiner als die alte Baseline oder beobachtete Null) und zwei
unabhängig erneuerte kompatible Energie/Zeit-Paare; Ankertoleranz eine Sekunde.
Gleiche/wachsende erste Zähler ohne Reset bleiben `SESSION_BOUNDARY_PENDING`.
Ein bestätigter neuer Sessionbeginn zählt den ersten Zähler ab null. Ein sicher
zugeordneter verspäteter alter Endzähler wird noch gezählt; eine unklare Restenergie
bleibt gesperrt. Unbekannte Energieaufteilung über eine Periodengrenze ergibt
`SESSION_WINDOW_AMBIGUOUS`, ohne die gespeicherte Bilanz umzudeuten.

Unveränderte Energie mit nicht fallendem Rohzeitgeber kann bei durchgehend
beobachteter Verbindung neutral nutzbar bleiben. Daraus folgt keine neue
Sessionidentität. Nach pausiertem Ladezeitgeber kann positive Energie weiterhin
unzuordenbar bleiben. Der Quellzeitgeber ist nicht als unterbrechungsfreie Wanduhr
bewiesen. Ein beobachteter Rohzeitgeber-Rücksprung ohne Trennung verriegelt
`SESSION_TIME_ROLLBACK`; spätere plausible Werte löschen ihn nicht. Ein
128-Ereignis-Überlauf bei blockierter Datei-I/O ergibt `SESSION_EVIDENCE_OVERFLOW`.
Beide Fehler erhalten die bestätigte Bilanz statt Energie zu erraten.

**`SESSION_RESTART_UNCERTAIN` ist keine vorübergehende Frischewarnung.** Nach Boot
aus einem bereits getrennten oder verbundenen Null/Nullanker-Datensatz kann die
Historie eines unbestätigten Endzählers fehlen. Review, Redeploy, Warten, frische
Messwerte und Periodenwechsel heben diese Sperre absichtlich nicht auf. Es gibt
im neuen lokalen Build einen ausdrücklich beaufsichtigten, standardmäßig gesperrten
Abgleich nach [SHADOW_RECOVERY.md](SHADOW_RECOVERY.md). Er setzt eine unabhängig
belegte vollständige Periodensumme voraus; diese ist heute unbekannt. Dateien
erhalten, bis dahin bei passiver Diagnose bleiben; keine Löschung oder
Pfadänderung zum Erzwingen von `PLAN_VALID`. Eine im laufenden Prozess beobachtete
Trennung und Fortsetzung einer bekannten gespeicherten Identität bleiben möglich.

Gewöhnliche kontinuierliche Energie wird höchstens alle zehn Sekunden gespeichert;
der neueste bestätigte Kandidat wird zusammengefasst. Grenzen werden zeitnah
gespeichert. Noch nicht zurückgelesene Energie trägt keinen nutzbaren Plan.
Das bytegenaue Shadow-Readback belegt keine `fsync`-/Stromausfallfestigkeit.
Weder elektrische Grenzen, Quellsemantik, effektive Broker-ACLs noch tatsächliche
Runtime-/Speicherlast sind damit am Gerät abgenommen.

Jeder Zyklus verwendet ausschließlich Netzenergie bis einschließlich
des konfigurierten Tesla-Preislimits, dessen Vorgabe 0,30 EUR/kWh beträgt.
Der billigste passende Preis wird zuerst gewählt, gleiche Preise
nach frühestem Start; die Darstellung ist zeitlich sortiert. Der letzte Zyklus
kann verkürzt sein. Geplante PV-, Batterie- und Batterieexportenergie bleiben
0 kWh, die ESS-Aktion `ESS_NORMAL`; `forecast_quality: unavailable` bedeutet
fehlende Prognose. Tatsächliches Laden unter bestehenden Reglern darf vom
Shadow-Plan abweichen und wird nicht durch ihn verändert.

Bei unerwarteten Daten, Geheimnissen in Ausgaben oder unklarer Bilanz die
Beobachtung abbrechen: im Editor den Shadow-Tab deaktivieren und nur diese
Änderung deployen. **Ein deaktivierter Tab stoppt nur Beobachtung/Publikation,
nicht die Hardware oder bestehende Regler.** Keine ESS-/EVCS-Einstellung wird
zurückgestellt, weil der Tab keine geändert hat. Die HA-Entitäten nach Ablauf
von 30/180 Sekunden als nicht aktuell behandeln; bei einem gemeinsam genutzten
Broker-Konfigurations-Node ist ein sofortiges `offline` nicht garantiert.

Session-Slots und private Protokolle erhalten. Für eine Wiederaufnahme Ursache
klären, dieselbe einzelne Instanz mit derselben Bilanz verwenden, Tab aktivieren
und nur ihn deployen; Boot-/Readback-/Aktualitätsprüfung wiederholen. Bei einem
Importfehler nur den neuen Tab entfernen und den vorherigen Stand anhand des
privaten Backups prüfen. Keine öffentlichen vollständigen Exporte zur Diagnose.
Diese Abnahme erteilt keine Freigabe für Hardwaresteuerung.

## 9. Abnahmeprotokoll nach drei bis sieben Tagen

Zeitraum: __________ bis __________; Betreiber: __________; Release/Commit:
__________. Für jede Zeile Befund und Nachweis eintragen; offene oder negative
Befunde bedeuten keine abgeschlossene Shadow-Abnahme. Beobachtungsdaten sind
noch vom Betreiber zu erheben.

Vor der Unterschrift beide Erhaltungsnachweise abschließen:

1. Nach der Beobachtung im Node-RED-Menü erneut **Export → all flows** wählen und
   den vollständigen Export privat mit Datum speichern. Mit dem ursprünglichen
   All-Flow-Backup aus Abschnitt 2 vergleichen: alle nicht zur vereinbarten
   Shadow-Aktualisierung gehörenden Tabs mit ihren Nodes, Verbindungen,
   Konfigurationen und Aktivierungszuständen müssen unverändert sein.
   Bei Erstimport darf nur der neue Shadow-Tab samt eigenen Nodes und
   Broker-Konfigurations-Node hinzukommen; bei einem Upgrade dürfen nur die zuvor
   zugeordneten Shadow-Nodes wie vereinbart aktualisiert sein. Lokale Services,
   Credentials, Anlagenwerte und deaktivierte Zustände müssen erhalten bleiben.
   Die Zuordnung über Node-IDs und bei Importänderungen über den geprüften Graphen prüfen,
   damit eine bloß andere Exportreihenfolge nicht als Inhaltsänderung zählt.
   Backup-/Exportnamen und Vergleichsergebnis im Protokoll festhalten. Jede
   Änderung an vorbestehenden Flows vor der Abnahme klären; beide Exporte bleiben
   privat und werden nicht in Git oder öffentliche Fehlerberichte übernommen.
2. Im selben lokalen Release-Checkout nach der Beobachtung die eingefrorenen
   Artefakte erneut prüfen und Ausgabe mit Datum im Protokoll ablegen:

   ```bash
   sha256sum flows.json flows-cerbo-test.json
   ```

   Die Ausgabe muss erneut exakt diesen gepinnten Werten entsprechen:

   ```text
   90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db  flows.json
   86285b6c833414a7a4d951db6fc7e8d4b81988b78724543b71ea47549d2c6515  flows-cerbo-test.json
   ```

   Beide Hashes mit Abschnitt 4 und der gespeicherten Vorabprüfung vergleichen.
   Bei Abweichung keine Abnahme unterschreiben; Ursache klären und Nachweis
   wiederholen, ohne einen geänderten Hash als neue Vergleichsbasis zu übernehmen.

| Kriterium | Nachweis / bestanden / offen |
| --- | --- |
| Alle 13 lokalen Eingänge plausibel und aktuell, Pflichttelemetrie höchstens 30 s alt; Ausfall ergibt `PLAN_INVALID`. | __________ |
| Tibber aktuell (höchstens 600 s) und lückenlos bis zur 07:00-Werktagsdeadline; fehlende Abdeckung ergibt `PLAN_INVALID`. | __________ |
| 10-kWh-Periodenziel: beobachtete gelieferte Energie plus vollständiger Plan deckt das Ziel ohne Doppelzählung; Teilplan/Unmöglichkeit und `missing_kwh` sind erklärt. | __________ |
| Zyklen des Standardplans höchstens zum konfigurierten Preislimit, ganzzahlig mindestens 6 A und innerhalb Gesamt-/Phasengrenzen; teurere Intervalle nur in der optionalen Tesla-Fallback-Vorschau. | __________ |
| HA zeigt aktuellen Status und alle zukünftigen Zyklen mit Start, Ende, Preis, Strom und kWh; nach Neustart periodische Wiederkehr, nach Ausfall Ablauf. HA bleibt reine Anzeige. | __________ |
| Neuer Tibber-Token nur im lokalen HTTP-Credential, MQTT-Credentials nur lokal; keine Geheimnisse, Home-/Service-IDs oder Rohfehler in Debug/MQTT. Adminzugang authentifiziert und nicht öffentlich. | __________ |
| Null Hardware-Writer und Victron-Ausgänge; die MQTT-Eingänge sind ausschließlich für sechs Einstellungen und Tesla-SoC freigegeben. | __________ |
| ESS-/EVCS-Einstellungen vor/nach Beobachtung unverändert durch den Shadow-Tab; vorhandene externe Regler und deren normales Verhalten dokumentiert. | __________ |
| Vollständiger Flow-Export mit All-Flow-Backup verglichen: nur vereinbarte Shadow-Ergänzung/-Aktualisierung, alle anderen Tabs/Nodes/Verbindungen/Konfigurationen unverändert; private Konfiguration und deaktivierte Zustände erhalten. | Vorab-Backup: __________; Abschlussexport: __________; Vergleich/Befund: __________ |
| `sha256sum flows.json flows-cerbo-test.json` nach Beobachtung wiederholt: beide Hashes entsprechen exakt den oben gepinnten Werten und der Vorabprüfung. | Prüfdatum: __________; gespeicherte Ausgabe: __________; Vergleich/Befund: __________ |
| Drei bis sieben Tage Beobachtung, natürliche Replug-/Restart-Ereignisse soweit aufgetreten dokumentiert; Bilanz erhalten, offene Fehler geklärt. | __________ |
