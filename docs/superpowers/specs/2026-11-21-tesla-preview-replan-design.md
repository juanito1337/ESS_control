# Tesla-Vorschau ab jetzt neu planen

## Auftrag und vorhandene Zustimmung

Der Nutzer fordert ausdrücklich den Button „Vorschau ab jetzt neu planen“ und
den Abruf des aktuellen Tesla-Ladestands. Er übernimmt den im vorigen Austausch
vorgeschlagenen Ansatz. Die bestehende Vorschau, Home Assistant, Tesla Fleet
und MQTT werden erweitert. Es werden keine Ladebefehle ausgeführt.

## Entwurf

Ein Home-Assistant-Script ruft den neuen Dienst
`ess_tesla_soc.refresh_preview` auf. Der Dienst verwendet das bereits konfigurierte
Fahrzeug, erzeugt eine zufällige Anforderungs-ID und veröffentlicht zuerst eine
nicht gespeicherte MQTT-Anforderung. Er aktualisiert den Fleet-Status, verwendet
bei Bedarf die genau zugeordnete native Wake-Schaltfläche und wartet höchstens
120 Sekunden auf einen neuen Tesla-Zeitstempel. Vorhandene OAuth-Rechte werden
nicht erweitert. Fehlende Wake-Rechte oder Abfragefehler werden verständlich
angezeigt. Ein vorhandener Messwert wird niemals auf die aktuelle Uhrzeit gesetzt.

Node-RED nimmt diese Anforderung nur bei frischer, verbundener Wallbox entgegen.
Das neue Fenster beginnt bei der expliziten Anforderung und gilt für die bereits
eingestellten 1–24 Stunden. Es bleibt gesperrt, bis die korrelierte Antwort einen
Tesla-Messwert mit Originalzeitstempel nach dem Anforderungszeitpunkt enthält.
Das physische Einsteckdatum bleibt separat. Ein Abziehen, eine Unterbrechung der
Steckzustandsbeobachtung, ein Fehler oder ein Neustart entwertet die manuelle
Vorschau. Späte, wiederholte oder gespeicherte Nachrichten starten kein Fenster.

## MQTT-Vertrag

- Anforderung: `ess_control/cerbo/preview/tesla/replan`
  `{schema_version:1, request_id:<32 hex>, requested_at:<UTC ISO ms>}`.
- Antwort: `ess_control/cerbo/preview/tesla/soc/response`
  Erfolg `{schema_version:1, request_id, status:"ok", soc:<0..100>,
  observed_at:<UTC ISO ms>, cable_connected:true}`.
  Fehler `{schema_version:1, request_id, status:"error", reason:<fester Code>}`.
- Beide QoS 1, `retain:false`. Keine Änderung am bisherigen passiven SoC-Topic.
- Feste Fehlercodes: `FLEET_UNAVAILABLE`, `WAKE_UNAVAILABLE`, `REFRESH_FAILED`,
  `FRESH_SOC_TIMEOUT`, `VEHICLE_DISCONNECTED`, `MQTT_UNAVAILABLE`.
- Node-RED wartet höchstens 130 Sekunden, nimmt keine Anforderung älter als
  30 Sekunden an und lässt maximal eine laufende Anforderung zu.

Die Abfrage respektiert Teslas Ratenbegrenzung. Bei einem nachgewiesenen 429
meldet sie `FLEET_RATE_LIMITED` und führt während der Rückstellzeit keine
weiteren erzwungenen Abfragen oder Wake-Aufrufe aus. Der Cerbo-MQTT-Client
verwendet MQTT 5 mit Retain-as-published und Retain-handling 2; dadurch lassen
sich auch während einer laufenden Verbindung gespeicherte Nachrichten ablehnen.
Ein Boot-/Verbindungs-Untergrenzzeitpunkt verhindert, dass ein gepufferter
Button-Klick eine spätere physische Sitzung aktiviert.

## Darstellung und Grenzen

Die Vorschau erhält `window_started_at` und `window_source:"MANUAL"` sowie einen
prüfbaren Aktualisierungsstatus. `plugged_at` bezeichnet weiterhin ausschließlich
eine beobachtete Steckflanke. Altinstallationen funktionieren mit den bisherigen
Feldern weiter. Das Dashboard zeigt „Ladestand wird abgefragt“, Fehler mit
Zeitpunkt, den tatsächlichen Messzeitpunkt und den Beginn des neuen Fensters.
Eine neue, unabhängig beobachtete physische Steckflanke beendet den Vorrang
einer fehlgeschlagenen manuellen Vorschau. Die normale Vorschau darf dann mit
einem eigenen neuen Fahrzeugmesswert beginnen. Die alte manuelle Sitzung und
ihre Antworten bleiben entwertet. Solange die manuelle Vorschau aktiv ist,
verwendet sie ausschließlich ihren korrelierten Messwert; das passive Topic
enthält keine Fahrzeugidentität und darf ihn nicht ersetzen.

Die Dashboard-Aktion ruft das benannte Script direkt auf, damit ein Fehler vor
dem ersten MQTT-Versand auch ohne Cerbo-Rückmeldung am Button sichtbar ist.
Alle Preis-, Ziel- und Leistungsgrenzen bleiben wirksam. Die Session-Historie,
Dynamic ESS und die Wallbox-Teststeuerung werden nicht zurückgesetzt.

## Abgewogene Umsetzung

Ein einfaches Zurücksetzen des Einsteckdatums würde physische Beobachtungen
verfälschen. Dauerhaftes Aufwecken würde unnötige Tesla-Abfragen erzeugen. Daher
wird der konkret angeforderte einmalige Abruf mit separatem Vorschaufenster
umgesetzt. Testen erfolgt offline; kein unbeaufsichtigter Ladetest.

## Nachweise

Reproduzierbare Tests decken Erfolg mit neuer Tesla-Messzeit, unveränderten SoC
mit neuer Messzeit, Schlaf/Wake, fehlende Rechte, Timeout, MQTT-Fehler, späte und
doppelte Antworten, abgezogene Wallbox, Neustart sowie die Anzeige ab. Exportierte
Flows werden mit den aktuellen Quellen neu erzeugt und geprüft. Das Ergebnis
wird als installierbares Update mit Anleitung geliefert. Installation und ein
tatsächlich am Fahrzeug ausgelöster Abruf werden gesondert ausgewiesen.
