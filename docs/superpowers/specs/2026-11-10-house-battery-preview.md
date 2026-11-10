# Hausakku im passiven Shadow-Plan

Der Shadow-Flow zeigt im Reiter **Preise & Ladeplan** die geplante Anhebung
des eingestellten Mindest-SoC und den Rücksetzzeitpunkt. Das Ziel für den
Hausakku ist 80 %. Im bestehenden Node-RED-Block LOCAL CONFIG stehen getrennte
Preisgrenzen für Tesla und Hausakku in EUR/kWh. Der Tesla startet mit dem
bisherigen Grenzwert 0,30. Der Betreiber trägt die Hausakku-Grenze ein.

Die Hausakku-Vorschau wählt ab jetzt das erste zusammenhängende veröffentlichte
Tariffenster bis einschließlich der konfigurierten Preisgrenze. Ende ist der
erste teurere Zeitpunkt oder das Ende der veröffentlichten Preise. Die
Vorschau braucht frischen Ist-SoC, eingestellten Mindest-SoC und Tarifdaten.
Sie schlägt die Anhebung nur vor, wenn das Ziel über beiden SoC-Werten liegt.
Die Rechnung verwendet die beiden Hausakku-Messwerte direkt und bleibt bei
gesperrter EV-Bilanz auswertbar. Es sind unabhängige Vorschläge. Der Hausakku-
Vorschlag enthält keinen prognostizierten Ladestrom und keine Ladeenergiemenge.
Der Shadow-Flow liest die Messwerte und veröffentlicht die Vorschau auf MQTT.
