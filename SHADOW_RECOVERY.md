# Beaufsichtigter Shadow-Bilanzabgleich

Dieser Ablauf gilt nur für den neuen lokalen [Shadow-Build](flows-ess-shadow.json)
und `SESSION_RESTART_UNCERTAIN`. Installation und echte Recovery sind noch nicht
abgenommen. Er schreibt ausschließlich lokale Bilanz-/Auditdateien und erteilt
keine Hardwarefreigabe. [Aktuelle Übergabe](TEST_RUN_2026-11-07.md) und
[Upgrade-/Konfigurationsanleitung](ESS_SHADOW.md) zuerst lesen.

**Heute fehlt die vollständige aktuelle Periodenhistorie. Deshalb bleibt Recovery
deaktiviert.** Der am alten Stand beobachtete Sessionzähler von 4,54 kWh ist weder
Periodensumme noch Nachweis fehlender Endenergie. Unbekannt bleibt unbekannt;
weder `0` noch ein Sessionzähler dürfen als Ersatz eingetragen werden.

## Voraussetzungen und unabhängiges Backup

Der Betreiber bleibt vom Beginn der Vorbereitung bis zum geprüften Abschluss
anwesend. Genau eine bekannte Shadow-Instanz und kein anderer Schreiber derselben
Dateien dürfen laufen. Auch alte/deaktivierte Tabs, externe Prozesse und eine
zweite Node-RED-Instanz prüfen. Dynamic ESS und andere Anlagenregler werden durch
den Shadow nicht gesteuert; der EV muss physisch abgesteckt bleiben.

1. Vor Änderung vollständigen privaten All-Flow-Export und Node-RED-Verzeichnis
   einschließlich Einstellungen/Credentials sichern. Beide Slotdateien
   `/data/home/nodered/.node-red/ess-shadow-session-a.json` und
   `/data/home/nodered/.node-red/ess-shadow-session-b.json` unabhängig vom laufenden
   Flow sichern, einschließlich unveränderter Rohbytes. Fehlt ein Slot, auch seine
   Abwesenheit dokumentieren. Alle vorhandenen
   `ess-shadow-session-recovery-*.json` mitsichern. Backup an getrenntem privatem
   Ort öffnen/prüfen und Wiederherstellungsweg klären. Der spätere Audit ist kein
   Ersatz für dieses vorab gesicherte Backup.
2. Aktuelle Mobilitätsperiode, vollständige gelieferte Energie seit deren Beginn
   bis zum abgesteckten Cutover und sämtliche früheren Session-Enden unabhängig
   nachvollziehen. Belege einschließlich alter Rest-/Endenergie privat aufbewahren.
   Die manuelle Bestätigung ist eine Betreiberbehauptung, kein Telemetriebeweis.
   Ohne diese vollständige Zuordnung stoppen. Kein automatischer Reset oder
   Periodenwechsel kann die fehlende Historie ersetzen.
3. In der installierten Oberfläche den einzelnen Shadow-Tab auswählen. Rechts die
   Seitenleiste **Context data** öffnen (gegebenenfalls über das Seitenleistenmenü),
   den **Flow**-Kontext wählen und über die dortige Aktualisieren-Schaltfläche neu
   laden. Keine Tastenkombination voraussetzen; sie funktionierte beim Betreiber
   nicht. Die genaue Menüposition hängt von der installierten Node-RED-Version ab.
   Nur lesen, keine Kontextwerte bearbeiten. Den privaten Kontext nicht öffentlich
   exportieren oder als vollständigen Screenshot teilen.
4. Im Flow-Kontext `essShadow` folgende Felder lesen:

   | Feld | Verwendung |
   | --- | --- |
   | `view.plan.windowId` | **Aktuelle** Periode für `windowId`; `view.plan.deadlineMs` zeigt deren Deadline. Bei fehlendem aktuellen View stoppen. |
   | `ledger.record.sequence` | Ausgewählte bestätigte Quellsequenz für `sourceSequence`; nicht von einer alten Notiz übernehmen. |
   | `ledger.slot`, `ledger.record.windowId`, `ledger.record.deliveredKwh` | Ausgewählten Quellslot und alten Bilanzstand mit Backup abgleichen. Die gespeicherte Periode darf älter als die aktuelle sein. |
   | `sessionReason`, `ledger.ready`, `io` | Nur `SESSION_RESTART_UNCERTAIN`, lesbare gültige Quelle und keine laufende gewöhnliche Datei-I/O sind zulässig. |
   | `samples` | Alle 13 Werte mit `value`, `observedAtMs`, `revision` lokal auf Plausibilität/Aktualität prüfen. |

   Aktuelles `window_id` ist zusätzlich im bereinigten Plan auf
   `ess_control/cerbo/plan` enthalten. Für den Ablauf ist keine MQTT-Steuerung
   nötig. Recovery-Fortschritt ausschließlich über den öffentlichen Flow-Kontext
   **`essShadowRecoveryStatus` mit `{phase, reason}`** verfolgen; fehlt er vor dem
   ersten PREVIEW, ist noch kein Versuch gestartet. `essShadowRecoveryOwner` ist
   privater Implementierungszustand und kein Bedienfeld.
5. Beide Slots müssen gültig oder tatsächlich fehlend sein; die ausgewählte Quelle
   muss zur Runtime passen. Korrupte/widersprüchliche Slots, andere Sessionfehler,
   unklare Writer oder eine bestehende Dateisperre zuerst klären. Keine Slotdatei,
   Auditdatei, Kontext-Sperre oder Pfadangabe ändern/löschen, um fortzufahren.

## Lokale Betreiberfakten vor PREVIEW konfigurieren

Den Function-Node **`LOCAL RECOVERY: operator facts; default disabled`** öffnen
(Build-ID `shadow-recovery-config`, nach Import eventuell neu vergeben). Im normalen
Tab **On Message** das einzige `const local`-Objekt bearbeiten, nicht Initialize /
On Start. Alle Felder bleiben im ausgelieferten Artefakt `null` beziehungsweise
`false`; keine echten Werte ins Repository oder einen öffentlichen Export kopieren.

| Feld | Vor Ort zwingend erforderlich |
| --- | --- |
| `enabled` | Nur für diesen beaufsichtigten Abgleich `true`. |
| `windowId` | Exakter aktueller Wert aus `essShadow.view.plan.windowId`. |
| `sourceSequence` | Aktuelle positive Ganzzahl aus `essShadow.ledger.record.sequence`. |
| `deliveredKwh` | Unabhängig belegte vollständige nichtnegative Periodensumme durch den Cutover, einschließlich aller alten Endenergien; kein Schätzwert. |
| `operatorReference` | Private nachvollziehbare Referenz des bestätigenden Betreibers. |
| `evidenceReference` | Private Referenz auf vollständige Historie und Belege. |
| `backupReference` | Private Referenz auf das geprüfte unabhängige Backup beider Slots und vorhandener Audits. |
| `attemptId` | Neue eindeutige Kennung mit exakt 32 kleinen Hexzeichen (`0–9`, `a–f`), vor Ort erzeugen; keine wiederverwendete Kennung. |
| `confirmCompleteHistory` | Nur bei tatsächlich vollständiger belegter Historie `true`. |
| `confirmBackupSaved` | Nur nach geprüftem unabhängigen Backup `true`. |

Die drei Referenzen sind nicht leer, höchstens 128 Zeichen und ohne
Steuerzeichen. Keine Geheimnisse hineinschreiben. Sie bleiben lokal in Fakten und
Audit, erscheinen nicht in Debug/MQTT. Die Summe darf eine bereits bestätigte
Summe derselben Periode nicht vermindern und muss physikalisch plausibel sein;
diese Prüfungen beweisen ihre Vollständigkeit nicht.

Nur die beabsichtigte lokale Konfiguration **vor PREVIEW** deployen. Die
Initialisierung ändert eine Konfigurationsversion und verwirft alte Vorschläge.
Zwischen PREVIEW und APPLY weder editieren noch deployen, neustarten oder Pfade
ändern. Nachrichten-Payloads, MQTT und HA können keine Betreiberfakten liefern.

## PREVIEW und APPLY unter durchgehender Beobachtung

1. Abgesteckten EV in der realen Oberfläche bestätigen: `/Status` muss exakt `0`
   (disconnected) sein. Gemessener `/Current`, `/Ac/Power` sowie alle drei
   `/Ac/L1/Power`, `/Ac/L2/Power`, `/Ac/L3/Power` müssen **exakt 0** zeigen.
   SetCurrent/MaxCurrent sind keine Lastmessung. Alle 13 Pflichtwerte müssen
   gültig und höchstens 30 Sekunden alt sein. Kein anderer Verbraucher darf
   den beobachteten EVCS-Zustand verändern.
2. Den Inject **`MANUAL RECOVERY PREVIEW`** einmal lokal anklicken. Er ist manuell,
   ohne Start-/Wiederholungszeitplan. PREVIEW schreibt **keine Datei**.
   `essShadowRecoveryStatus` aktualisieren: `COLLECTING` erwartet neue Belege.
   Nach PREVIEW muss auch der disconnected-Status erneut eintreffen. Zwei
   unabhängige Energie-/Zeit-Paare mit jeweils neuen Revisionen und steigenden
   Empfangszeitstempeln müssen dieselben nichtnegativen Zählerwerte bestätigen.
   Nicht manuell nachbilden oder Samples injizieren. Ein nichtnull Sessionzeitwert
   ist zulässig und wird nicht als erfundener Wanduhranker benutzt.
3. Der zweite passende Paarbeleg friert den Cutover ein. `READ_SOURCE` liest beide
   Slots als Rohbytes und prüft, dass das fest abgeleitete Audit-Ziel fehlt;
   `READY` bedeutet, dass der unveränderliche Vorschlag bereitsteht. Schon jede
   existierende Auditdatei unter dieser Kennung führt zur Ablehnung.
4. Sofort bei `READY` nochmals unveränderten abgesteckten Nullstrom-/Nullleistungs-
   Zustand prüfen und **`MANUAL RECOVERY APPLY`** einmal lokal anklicken. Der gesamte
   Versuch hat ab PREVIEW höchstens **60 Sekunden** einschließlich aller Reads,
   Writes und Aktivierung. Die ursprünglichen eingefrorenen Status-/Energie-/Zeit-
   Belege selbst dürfen bei Aktivierung höchstens **30 Sekunden** alt sein.
   Neue identische Werte verlängern weder diese Frist noch die 60 Sekunden.
5. Erwartete Folge: `WRITE_AUDIT` → exaktes binäres Rücklesen nach Dateischluss →
   `WRITE_LEDGER` in den inaktiven Slot → exaktes binäres Rücklesen → `ACTIVE`.
   Nur beide passenden Bytebestätigungen und alle noch gültigen Belege erlauben
   die einmalige Laufzeitaktivierung. Der neue Datensatz bleibt Schema 2,
   Sequenz Quelle+1, aktuelle Periode, attestierte Summe, disconnected und ohne
   erfundenen Sessionanker. Es wird keine zusätzliche Zählerdifferenz geraten.
6. `ACTIVE` ist die Recovery-Phase, keine Zusage eines gültigen Preisplans. Aktuelle
   Bilanz/Sequenz und `reason` privat prüfen und den Audit mit sichern. Späteres
   echtes Anstecken benötigt weiterhin den gewöhnlichen Reset-/Zeitanker- und
   Zwei-Paar-Beweis. Der Shadow startet keine Ladung. Nach geprüftem Abschluss
   die Betreiberfakten wieder auf `enabled:false`, Referenzen/Werte `null` und
   Bestätigungen `false` setzen; erst jetzt deployen. Ein dadurch oder später
   neu erzeugter Runtime-Zustand kann wieder Abgleich benötigen; keine
   Freigabe über Neustarts behaupten.

Ein Reconnect, auch mit sofortiger Rückkehr, geänderte Energie/Zeit oder gemessene
Last, ungültige/veraltete Pflichtwerte, ein roter Status/Catch selbst mit später
gesunden Werten, Zeitrücksprung, Konfigurations-/Perioden-/Generationswechsel oder
Belegüberlauf macht den Versuch dauerhaft ungültig. Nicht durch Rückstellen der
Werte fortsetzen. Ohne offene Writes darf erst nach Ursachenklärung, neuem
Backup-/Faktenabgleich und neuer Kennung ein neuer PREVIEW erfolgen.

## Fehler, Teilcommit und Neustart

| Befund | Konsequenz |
| --- | --- |
| `FAILED` vor einem Write, etwa `RECOVERY_FACTS_INVALID`, `RECOVERY_NOT_QUIESCENT`, `RECOVERY_SOURCE_MISMATCH`, `RECOVERY_AUDIT_NOT_ABSENT` | Keine Aktivierung. Quellen/Backups/Audits erhalten, Ursache klären; Kollision nie durch Löschen des Audits umgehen. |
| Audit exakt bestätigt, Ledger nicht ausgegeben | Audit dokumentiert nur die beabsichtigte Transaktion. Keine Laufzeitfreigabe. |
| `RECOVERY_WRITE_UNVERIFIED`, Fehler, Timeout, falsche/textuelle Rücklesung oder ausstehender Callback | Ausgang des Writes unbekannt. Die gemeinsame Dateisperre bleibt auf unbestimmte Zeit geschlossen; keine automatischen Wiederholungen oder parallelen gewöhnlichen Writes. Ein neuer PREVIEW darf das offene Ticket nicht ersetzen. |
| Ledger tatsächlich geschrieben, aber Belege inzwischen ungültig | Späte exakte Rücklesung erfasst den tatsächlich bestätigten Datensatz, aktiviert aber keinen fehlgeschlagenen Versuch. Kein blindes Rückspielen eines älteren Slots. |
| Redeploy mit altem ausstehendem Write | Besitzer und gemeinsame Sperre bleiben außerhalb der neuen Runtime erhalten. Nur die eigene exakte Rücklesung kann die Sperre erledigen; ein alter Callback aktiviert keine neue Runtime. Neue Quellenlesung ist nötig. |
| Späterer Prozessneustart, auch nach `ACTIVE` | Alte Audits geben beim Start keinerlei Autorität. Die Laufzeitfreigabe ist weg; die übliche Neustartunsicherheit erfordert bei entsprechendem Zustand erneut beaufsichtigten Abgleich. |

Eine späte exakt korrelierte Rücklesung kann ausschließlich ihre eigene Sperre
erledigen und einen tatsächlichen Commit melden. Sie belebt einen fehlgeschlagenen
Versuch nicht wieder. Unbekannter Schreibausgang ist kein Grund, Sperren, Besitzer,
Dateien oder Pfade zu löschen/wechseln. Bei Prozessverlust unabhängiges Backup,
beide Slots und alle Audits erhalten und den tatsächlichen Ausgang mit dem
Betreiber klären, bevor ein neuer Versuch geplant wird. Keine automatische oder
blinde Rücknahme: Sie könnte bereits bestätigte Energie verlieren.

Das Audit liegt fest unter
`/data/home/nodered/.node-red/ess-shadow-session-recovery-<attemptId>.json`.
Es enthält Original-Rohbytes beider Slots (oder dokumentierte Abwesenheit), Quelle,
Kandidat, Fakten und eingefrorene Belege. Sein Status lautet **`INTENDED`**, auch
nach erfolgreicher Aktivierung; die Datei ist kein Abschlusszertifikat und niemals
Startberechtigung. Sie enthält private Referenzen und Anlagenwerte.

Die Abwesenheitsprüfung vor dem Core-Overwrite setzt **eine Instanz und keinen
anderen Dateischreiber** voraus. Sie bietet kein exklusives Dateianlegen und
keinen atomaren No-Clobber-Schutz gegen externe konkurrierende Writer. Dateischluss
und bytegenaues Readback belegen weder `fsync` noch Haltbarkeit bei hartem
Stromausfall. Diese Grenzen und die noch offene installierte Core-/Dateisystem-
Abnahme dürfen nicht durch das lokale Testergebnis ersetzt werden.
