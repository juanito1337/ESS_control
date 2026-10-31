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
ESS-Eigenverbrauchsregelung soll weiterlaufen. Node-RED läuft derzeit auf einem
separaten Rechner.

Diese erste Version ist noch nicht angepasst: Der Flow enthält Entladelogik
und lokale Victron-Nodes. Die externe Anbindung, benötigte Nodes, Anlagenparameter
und Stunden-/Viertelstundenpreise müssen vor dem Einsatz geprüft und angepasst werden.

JSON-Struktur und eindeutige Node-IDs wurden geprüft. Kein Anlagentest durchgeführt.
Zugangsdaten niemals in Git speichern; vor Konfiguration und Prüfung nicht aktiv einsetzen.
