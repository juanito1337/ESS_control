# ESS_control

Node-RED-Grundlage für günstiges Netzladen eines Victron-ESS mit Tibber.

## Herkunft und Lizenz

Basis: [codeworkx/victron-tibber-ess-control](https://github.com/codeworkx/victron-tibber-ess-control),
Commit `d6d203eddf89c6b66bc429a0a1bfda71f31ebc1e`.
Originaldokumentation: [UPSTREAM_README.md](UPSTREAM_README.md).
Lizenz: GNU GPL v3, siehe [LICENSE](LICENSE).

Der Original-Flow wurde übernommen; das VRM-Token-Feld wurde geleert und JSON neu formatiert.

## Ziel und aktueller Stand

Ziel ist ausschließlich günstiges Netzladen mit Tibber. Die normale
ESS-Eigenverbrauchsregelung soll weiterlaufen. Eine frühere Installation lief auf
einem separaten Rechner; der aktuell deployte Gerätestand wurde nicht geprüft.

Der ursprüngliche `flows.json` ist noch nicht angepasst: Er enthält Entladelogik
und lokale Victron-Nodes. Die externe Anbindung, benötigte Nodes, Anlagenparameter
und Stunden-/Viertelstundenpreise müssen vor dem Einsatz geprüft und angepasst werden.

JSON-Struktur und eindeutige Node-IDs wurden geprüft. Kein Anlagentest durchgeführt.
Zugangsdaten niemals in Git speichern; vor Konfiguration und Prüfung nicht aktiv einsetzen.

Für den **04.11.2026 zuerst passiv** vorgehen: Die vollständige Übergabe mit
Importpfad, Backups, Prüfnachweisen und Stop-Regeln steht in
[TEST_RUN_2026-11-04.md](TEST_RUN_2026-11-04.md). Dafür ausschließlich
[flows-ess-shadow.json](flows-ess-shadow.json) im Editor importieren, gemäß
[ESS_SHADOW.md](ESS_SHADOW.md). Niemals die Runtime-Datei `flows.json` ersetzen
oder den Original-Flow zusätzlich aktivieren. Bereits konfigurierte und
deaktivierte Tabs erhalten; keine zweite aktive Instanz anlegen.

Dieser Stand ist lokal geprüft und nicht gepusht. Als der Remote-Feature-Stand
zuletzt geprüft wurde, lag er bei `a5ad1b9`; damit ist keine Aktualisierung auf
GitHub behauptet. Lokale Tests sind keine Geräte-, ACL- oder elektrische Abnahme
und keine Freigabe für unbeaufsichtigtes Laden.

## Eigenständiger Cerbo-GX-Testflow

Für einen beaufsichtigten Test auf dem Cerbo GX mit Venus OS Large gibt es
die separate Importdatei [flows-cerbo-test.json](flows-cerbo-test.json) und die
deutsche Schrittfolge [CERBO_TEST.md](CERBO_TEST.md). Der ursprüngliche
`flows.json` bleibt unverändert.

Der Testflow startet mit `ALLOW_LIVE_WRITES=false`. Ein neuer Live-Test
benötigt lokale Konfiguration, Live-Freigabe und anschließend den manuellen
Inject `LIVE-TEST ARM (manual)`. Er darf ausschließlich den Mindest-SoC
vorübergehend anheben: höchstens fünf zusätzliche Batterie-SoC-Prozentpunkte
und höchstens 15 Minuten. Eine gültige offene Journal-Session kann auch bei
deaktivierter Live-Freigabe die gespeicherte Baseline wiederherstellen.
Backups, alle drei lokalen Victron-Services und den manuellen Rückweg vorab
anhand der Anleitung prüfen.

Die 15 Minuten sind eine Software-Deadline ohne unabhängige physische Abschaltung.
`FAULT` oder `DISARMED` allein beweisen keine wiederhergestellte Baseline.

Die Softwaretests ersetzen keinen Hardwaretest: Auch für diesen neuen Flow
wurde kein Anlagentest durchgeführt. Tatsächliches Netzladen wird nicht
garantiert. Tibber-Zugangsdaten nur lokal eintragen und niemals öffentlich
exportieren oder committen.
