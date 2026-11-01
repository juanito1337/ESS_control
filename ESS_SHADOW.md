# Cerbo ESS + EV: passiver Shadow-Betrieb

Diese Anleitung gehört ausschließlich zu [flows-ess-shadow.json](flows-ess-shadow.json).
Der Tab `Cerbo ESS + EV shadow (READ ONLY)` beobachtet die Anlage, berechnet einen
Zukunftsplan und veröffentlicht bereinigte Anzeigedaten. Er enthält **null
Hardware-Writer**, null `victron-output-*`, null `mqtt in` und keine Command-Topics.
Ein Anstecken verändert weder ESS noch EVCS. Auch ein `PLAN_VALID` führt keine
Ladung aus. Home Assistant ist ausschließlich Anzeige.

**Dynamic ESS darf während dieses Shadow-Betriebs aktiv bleiben.** Bestehende
Regler behalten die Kontrolle; der Plan meldet `control_owner: EXTERNAL_OR_NONE`.
Keine ESS-/EVCS-Einstellung, kein Betriebsmodus und keine Stromgrenze wird für
diese Beobachtung geändert. [flows-cerbo-test.json](flows-cerbo-test.json) ist ein
separater Test und wird hier weder importiert noch als Ersatz verwendet. Auch
`flows.json` wird für diesen Ablauf nicht importiert oder zusätzlich aktiviert.

Das Release ist durch Softwaretests geprüft. Ein Import oder eine drei- bis
siebentägige Beobachtung auf einem echten Cerbo ist damit noch nicht nachgewiesen.
Die Abnahme am Ende ist vom Betreiber auszufüllen.

## 1. Zugang, Geheimnisse und Anlagenbasis vorbereiten

1. Venus OS Large mit Node-RED und der mitgelieferten offiziellen Victron-Palette
   verwenden; benötigt werden nur Core- und Victron-Eingangs-Nodes. Cerbo-Uhrzeit
   prüfen; die Planung verwendet `Europe/Berlin` einschließlich Sommerzeit.
   Ausgehendes HTTPS zu Tibber und eine Verbindung zum lokalen MQTT-Broker müssen
   möglich sein. Keine Live-Verbindung wird durch den lokalen Release-Build geöffnet.
2. **Vor Deployment den bisher verwendeten Tibber-Token widerrufen und rotieren.**
   Einen neuen persönlichen Token privat erzeugen und im Passwortspeicher ablegen.
   Eventuelle weitere legitime Verbraucher lokal auf den neuen Token umstellen.
   Den alten Token nicht erneut verwenden. Keine Tokenwerte in Tickets, Git,
   Screenshots, Function-Nodes, Debug oder MQTT kopieren.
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
   Der Flow liest beim Start beide Slots, schreibt Änderungen in den inaktiven
   Slot und akzeptiert sie erst nach geschlossenem Schreiben und bytegenauem
   Rücklesen. Nicht löschen oder editieren, um `SESSION_LEDGER_INVALID` zu umgehen.
   Beim ersten Einsatz sind beide fehlenden Slots zulässig; fehlender Schreibzugriff
   oder zwei beschädigte Slots sind es nicht. Genügend freien `/data`-Speicher und
   Schreibrecht des Node-RED-Benutzers auf sein Benutzerverzeichnis prüfen.
4. In der Cerbo-Oberfläche die ESS-/Dynamic-ESS-Konfiguration, Mindest-SoC sowie
   EVCS-Modus und Stromgrenzen privat dokumentieren. Aktive externe Regler notieren.
   Das ist die Vergleichsbasis nach der Beobachtung; keine Werte für den Shadow-Tab
   umstellen. Andere bestehende Flows bleiben außerhalb dieses Imports.

## 3. MQTT-Rechte vor dem Import einrichten

Der Cerbo-Benutzer darf **nur publizieren**, HA/Monitoring darf **nur abonnieren**.
Keine Subscription des Cerbo, keine Publish-Berechtigung für den Anzeigebenutzer,
keine Command-, `/set`-, `/start`- oder `/stop`-Topics. Keine globalen Rechte aus
anderen Rollen oder anonymem Zugriff erben. Folgendes ist eine konkrete
Mosquitto-ACL-Vorlage; die Benutzernamen lokal passend zuordnen:

```text
user ess_shadow_cerbo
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
Broker-Konfiguration/ACL-Prüfung bestätigen: Cerbo hat keine Leserechte;
HA/Monitoring hat keine Schreibrechte. Die Anzeige benötigt keine HA-Publikation;
etwaige zusätzliche MQTT-Funktionen der HA-Installation sind nicht Teil dieser
Konten. Der Shadow-Flow abonniert auch kein HA-Birth-Topic.

Alle Veröffentlichungen verwenden QoS 1. Die elf Discovery-Konfigurationen unter
`homeassistant/.../config` sind retained. `ess_control/cerbo/availability` ist
retained: `online` nach erfolgreichem Boot, `offline` als Broker-LWT bei
Verbindungsverlust und als Close-Nachricht beim regulären Verbindungsende.
Status (alle 10 Sekunden), Plan (bei Änderung, vor Ablauf der zuletzt
veröffentlichten Gültigkeit und spätestens alle 60 Sekunden)
und Events sind **nicht retained**. Ein alter Plan darf nach einem Neustart nicht
als aktuelle Entscheidung erscheinen. Discovery bleibt beim Broker erhalten;
Status-Entitäten laufen nach 30 Sekunden, Zukunftszyklen nach 180 Sekunden ohne
Nachricht ab. Bei einem HA-Neustart auf die nächste periodische Publikation warten.

## 4. Nur das Shadow-Artefakt importieren und alle Eingänge wählen

1. Lokal im Checkout mit Node.js 22 den Release-Build prüfen:

   ```bash
   env PATH=/tmp/codex-node-v22.14.0/bin:/usr/bin:/bin /tmp/codex-node-v22.14.0/bin/npm run verify
   sha256sum flows.json flows-cerbo-test.json
   ```

   Die eingefrorenen Hashes müssen sein:
   `90b617080d5f2f91d11c35a114f15eb2769e7dafdfb8f79511f363334d2762db`
   für `flows.json` und
   `d8e5b64aa7006feaca83ba89cf2e19fb9de8c943ffceb344d51b8d8f4911505f`
   für `flows-cerbo-test.json`. Der Build erzeugt beide separaten Artefakte; zum
   Cerbo übertragen wird hier ausschließlich `flows-ess-shadow.json`.
2. Den abgesicherten lokalen Node-RED-Editor anmelden. **Import → select a file**
   öffnen, exakt `flows-ess-shadow.json` wählen und als neuen Flow importieren.
   Genau eine Instanz des Tabs `Cerbo ESS + EV shadow (READ ONLY)` verwenden.
   Bei einem schon vorhandenen Shadow-Tab zuerst dessen Zustand/Backup klären,
   keine zweite Instanz mit demselben Session-Ledger starten. Noch nicht deployen.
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

1. Nur im Function-Node `LOCAL CONFIG: non-secret site limits` die sechs
   `null`-Werte im Objekt `local` durch geprüfte, **nicht geheime** Anlagenwerte
   ersetzen. Die anderen Function-Nodes und Produktregeln bleiben unverändert.

   | Lokaler Wert | Bedeutung und gültige Form |
   | --- | --- |
   | `EV_PHASES` | Tatsächlich verwendete Phasenanzahl, genau `1` oder `3`. |
   | `EV_PHASE_INDEXES` | Array mit genau so vielen eindeutigen Phasenindizes; `0=L1`, `1=L2`, `2=L3`. Dreiphasig `[0, 1, 2]`; einphasig nur der tatsächlich angeschlossene Index. |
   | `GRID_CONNECTION_LIMIT_KW` | Geprüfte Gesamtanschlussgrenze in kW, positiv. |
   | `GRID_RESERVE_KW` | Konservative Gesamtreserve für Hauslast/weitere Verbraucher in kW; mindestens `0`, kleiner als die Gesamtgrenze. |
   | `GRID_PHASE_LIMIT_A` | Array der drei realen Phasengrenzen `[L1, L2, L3]` in A, alle positiv. |
   | `GRID_PHASE_RESERVE_A` | Array der drei konservativen Reserven `[L1, L2, L3]` in A; je mindestens `0` und kleiner als die zugehörige Grenze. |

   Gesamt- und Phasenlimit begrenzen den Plan gemeinsam. Ohne ausreichenden
   Headroom für mindestens 6 A je genutzter Phase gibt es keinen Zyklus; bei
   drei Phasen sind das rund 4,14 kW. Geplant wird ganzzahlig bis maximal
   `min(16 A, EVCS-Maximalstrom, Anlagenlimit)` und höchstens 11 kW.
   Ein unbekannter Wert bleibt ungültig, statt durch einen Beispielwert ersetzt
   zu werden. Keine Reserven reduzieren, um einen gewünschten Plan zu erzwingen.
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
   sechs Werte geprüft, Credentials lokal gespeichert, keine zusätzlichen Nodes
   oder Leitungen. Er enthält null Victron-Ausgänge, null MQTT-Eingänge, keinerlei
   Hardware-Writer oder Command-Topic. Einen lokal konfigurierten Export mit
   Servicekennungen nicht veröffentlichen; Credentials und private Backups bleiben
   lokal. Für Weitergabe ausschließlich das unkonfigurierte Build-Artefakt nehmen.

## 6. Deployen und Zustände prüfen

1. Mit der Deployment-Auswahl für geänderte Flows nur den neuen Shadow-Tab
   deployen; unbeabsichtigt geänderte bestehende Flows vorher verwerfen. Kein
   ARM, kein Hardwaretest und keine Änderung an ESS/EVCS gehören zu diesem Ablauf.
2. Nach etwa 0,5 Sekunden beginnt der Boot mit beiden Session-Slots. Vor Abschluss
   der beiden Lesevorgänge gibt es noch keine Veröffentlichung. Danach werden
   gültige Session-Änderungen erst nach exaktem Readback verwendet. Bei einem
   unlesbaren/ungültigen Ledger erscheint ausschließlich der bereinigte ungültige
   Plan; fehlende Discovery/Status-Nachrichten können dabei Folge der Sperre sein.
3. HTTP-Abfrage alle 300 Sekunden, Preisalter höchstens 600 Sekunden; Status-Takt
   10 Sekunden und Plan-Takt 60 Sekunden prüfen. Debug zeigt nur feste bereinigte
   Ereigniscodes und Plan-IDs. Keine Debug-Nodes an HTTP-Antworten, rohe Messages,
   Fehlerobjekte oder Credential-Envelopes anschließen.
4. Alle 13 Messwerte mit der Cerbo-Anzeige vergleichen. Preise müssen lückenlos
   vom aktuellen Intervall bis zur nächsten Werktagsdeadline 07:00 Uhr Berlin
   reichen. Fehlende `tomorrow`-Daten, Wochenendhorizonte außerhalb der verfügbaren
   Preise, Datenlücken, falsche Home-Anzahl und veraltete Werte sind erwartbare
   Gründe für `PLAN_INVALID`; keine Slots extrapolieren oder Schutzgrenzen lockern.

   | Zustand | Bedeutung und Beobachtung |
   | --- | --- |
   | `PLAN_VALID` | Vollständiger gültiger Plan für die verbleibende Zielenergie; `EV_ABSENT` hat keine Zyklen, `EV_TARGET_SATISFIED` benötigt keine weitere Energie. Das bedeutet keine Ausführungsfreigabe. |
   | `PLAN_PARTIAL` | Gültige günstige Intervalle reichen nur für einen Teil; `missing_kwh` und `INSUFFICIENT_CHEAP_ENERGY` dokumentieren. Kein teurer Fallback. |
   | `PLAN_INFEASIBLE` | Zum Beispiel `NO_CHEAP_SLOTS`, `INSUFFICIENT_HEADROOM`, `EV_NOT_ACCEPTING_CHARGE` oder blockierter/wechselnder EVCS-Zustand. Keine Zyklen erzwingen. |
   | `PLAN_INVALID` | Konfiguration, Zeit, Pflichttelemetrie, Tarif oder Session-Ledger fehlen/sind unzuverlässig. Festen `reason` prüfen, Ursache lokal beheben und bis dahin keinen nutzbaren Plan annehmen. |

   Elektrotechnische Fehler/Reservestatus der EVCS sind ungültig; RFID-Warten,
   niedriger SoC und Start-/Stopp-/Phasenwechselzustände sind nicht planbar.
   `valid_until` ist eine kurze Gültigkeitsgrenze und kein Startkommando.
   Der Plan wird aus aktuellen Eingaben fortlaufend neu berechnet.

## 7. Home Assistant als reine Anzeige

1. Die MQTT-Integration mit dem getrennten Subscribe-Konto und dem bestehenden
   Discovery-Präfix `homeassistant` verbinden. Elf Anzeige-Entitäten müssen
   erscheinen: Verbindung, Planstatus, EV-Leistung, Session-Energie, Batterie-SoC,
   Mindest-SoC, aktueller Preis, nächster Start, nächstes Ende, fehlende kWh und
   Zukunftszyklen. Keine Automation, Schaltfläche oder MQTT-Publish-Aktion zum
   Cerbo anlegen. Die ACL verhindert jeden Rückkanal.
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
     {% set cycles = state_attr(entity, 'cycles') or [] %}
     **Status:** {{ states(entity) }}
     **Grund:** {{ state_attr(entity, 'reason') or 'keine aktuellen Daten' }}
     **Gültig bis:** {{ state_attr(entity, 'valid_until') or '—' }}

     | Start | Ende | Preis EUR/kWh | Strom A | Geplant kWh |
     | :--- | :--- | ---: | ---: | ---: |
     {% for cycle in cycles %}
     | {{ as_local(as_datetime(cycle.start)).strftime('%d.%m. %H:%M') }} | {{ as_local(as_datetime(cycle.end)).strftime('%d.%m. %H:%M') }} | {{ cycle.price_eur_per_kwh }} | {{ cycle.current_a }} | {{ cycle.energy_kwh }} |
     {% else %}
     | Keine aktuellen Zyklen | — | — | — | — |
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
verwechseln. Bei einem natürlichen Replug/Neustart prüfen, dass die Bilanz
erhalten bleibt. Das Ledger über Deployments hinweg nicht löschen.

Dieses noch nicht deployte Release verwendet für die lokalen Session-Slots
**Schema 2**. Es speichert zusätzlich den ermittelten Sessionbeginn und die
beobachtete Trennungszeit. Schema 1 und unbekannte Versionen werden ohne
automatische Migration als ungültig behandelt: Ohne diese Zeitinformationen
lässt sich ein Sitzungswechsel nicht sicher rekonstruieren. Vorhandene alte
Test-Slots sichern und die Bilanz klären; sie nicht zum Erzwingen eines gültigen
Plans löschen oder umschreiben. Die MQTT-Anzeigeschemas bleiben bei Version 1.

Status, Session-Energie und Session-Zeit müssen gemeinsam erneuert sein, bevor
eine Verbindungsänderung übernommen wird. Ein noch uneindeutiger Replug bleibt
vorübergehend `PLAN_INVALID`; passende neue Messwerte können ihn auflösen.
Ein bestätigter neuer Sessionbeginn nach der beobachteten Trennung zählt den
ersten Zählerstand ab null, auch wenn bereits Energie geladen wurde. Für die
sekundengenaue Session-Zeit gilt höchstens eine Sekunde Abweichung vom festen
Sessionbeginn; überlappt diese Unsicherheit die Trennungszeit, bleibt der
Replug uneindeutig. Ein Reset ohne beobachtete Trennung oder ein nicht erklärbarer
Sessionbeginn bleibt fail-closed und erfordert Klärung der Bilanz.

Jeder Zyklus verwendet ausschließlich Netzenergie bis einschließlich
0,30 EUR/kWh. Der billigste passende Preis wird zuerst gewählt, gleiche Preise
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
   All-Flow-Backup aus Abschnitt 2 vergleichen: alle vorbestehenden Tabs mit ihren
   Nodes, Verbindungen, Konfigurationen und Aktivierungszuständen müssen unverändert
   sein. Nur der neu hinzugefügte Shadow-Tab samt seinen eigenen neuen Nodes und
   Broker-Konfigurations-Node darf hinzukommen. Die Zuordnung über Node-IDs prüfen,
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
   d8e5b64aa7006feaca83ba89cf2e19fb9de8c943ffceb344d51b8d8f4911505f  flows-cerbo-test.json
   ```

   Beide Hashes mit Abschnitt 4 und der gespeicherten Vorabprüfung vergleichen.
   Bei Abweichung keine Abnahme unterschreiben; Ursache klären und Nachweis
   wiederholen, ohne einen geänderten Hash als neue Vergleichsbasis zu übernehmen.

| Kriterium | Nachweis / bestanden / offen |
| --- | --- |
| Alle 13 lokalen Eingänge plausibel und aktuell, Pflichttelemetrie höchstens 30 s alt; Ausfall ergibt `PLAN_INVALID`. | __________ |
| Tibber aktuell (höchstens 600 s) und lückenlos bis zur 07:00-Werktagsdeadline; fehlende Abdeckung ergibt `PLAN_INVALID`. | __________ |
| 10-kWh-Periodenziel: beobachtete gelieferte Energie plus vollständiger Plan deckt das Ziel ohne Doppelzählung; Teilplan/Unmöglichkeit und `missing_kwh` sind erklärt. | __________ |
| Alle Zyklen höchstens 0,30 EUR/kWh, ganzzahlig mindestens 6 A und innerhalb Gesamt-/Phasengrenzen; kein teurer Fallback. | __________ |
| HA zeigt aktuellen Status und alle zukünftigen Zyklen mit Start, Ende, Preis, Strom und kWh; nach Neustart periodische Wiederkehr, nach Ausfall Ablauf. HA bleibt reine Anzeige. | __________ |
| Neuer Tibber-Token nur im lokalen HTTP-Credential, MQTT-Credentials nur lokal; keine Geheimnisse, Home-/Service-IDs oder Rohfehler in Debug/MQTT. Adminzugang authentifiziert und nicht öffentlich. | __________ |
| Null Hardware-Writer, null Victron-Ausgänge, null MQTT-Eingänge/Command-Topics im Shadow-Tab; Cerbo publish-only und HA/Monitoring subscribe-only. | __________ |
| ESS-/EVCS-Einstellungen vor/nach Beobachtung unverändert durch den Shadow-Tab; vorhandene externe Regler und deren normales Verhalten dokumentiert. | __________ |
| Vollständiger Flow-Export nach Beobachtung mit ursprünglichem All-Flow-Backup verglichen: alle vorbestehenden Tabs/Nodes/Verbindungen/Konfigurationen unverändert; nur neuer Shadow-Tab samt eigenen neuen Nodes hinzugefügt. | Vorab-Backup: __________; Abschlussexport: __________; Vergleich/Befund: __________ |
| `sha256sum flows.json flows-cerbo-test.json` nach Beobachtung wiederholt: beide Hashes entsprechen exakt den oben gepinnten Werten und der Vorabprüfung. | Prüfdatum: __________; gespeicherte Ausgabe: __________; Vergleich/Befund: __________ |
| Drei bis sieben Tage Beobachtung, natürliche Replug-/Restart-Ereignisse soweit aufgetreten dokumentiert; Bilanz erhalten, offene Fehler geklärt. | __________ |
