# Tesla-Preisfenster und Ansteckerinnerung

Status: Am 29. November 2026 vom Nutzer freigegeben: „Ja, passt. Setz das
bitte mit Superpowers um. Die Ladeautomatik bleibt bis zum gemeinsamen Test
deaktiviert.“

## Gewünschtes Verhalten

Der Nutzer möchte günstige Tesla-Preisfenster auch bei abgestecktem Fahrzeug
sehen und vor dem nächsten Fenster eine Ansteckerinnerung erhalten. Nach dem
Vorschlag mit 60 Minuten Vorlauf wurden beide Kanäle gewählt: Home Assistant
und Push aufs Handy. Der vorhandene Dienst
`notify.mobile_app_pixel_8_pro` wurde am 29. November im Home-Assistant-Editor
lesend festgestellt; auch ein iPad ist registriert, wird aber nicht verwendet.

Die Ladeautomatik und der beaufsichtigte Wallbox-Test bleiben deaktiviert.
Es gibt keine Lade-, Stopp-, Modus- oder Tesla-Aufweckaktion durch diese Erweiterung.

## Ansätze

1. **Empfohlen: eine Preisfensterberechnung in Node-RED.** Ein kleiner reiner
   Baustein verarbeitet die bereits normalisierten Tibber-Preise und die
   bestätigte Tesla-Preisgrenze. Dashboard und HA-Erinnerung verwenden dieselben
   veröffentlichten Fenster. Benötigt ein Shadow- und ein HA-Update.
2. **Alternative: Berechnung ausschließlich in Home Assistant.** Nutzt den
   bestehenden Preishorizont und spart das Shadow-Update. HA müsste jedoch
   Preisvalidierung, Fensterzusammenführung und stabile Fensterkennungen selbst
   nachbilden. Diese zusätzliche Zuständigkeit ist hier der Nachteil.

Technische Empfehlung des Agenten: Ansatz 1. Die bestehende Tesla-Ladeplanung
und ihre Voraussetzungen für Ladestand, Einsteckzeit und Energiebedarf bleiben
unverändert. Preisfenster werden als eigene Information dargestellt.

## Preisfenster im Dashboard

- Alle bereits veröffentlichten günstigen Fenster für heute und morgen anzeigen,
  unabhängig von Stecker, Fahrzeug-Ladestand und Ausführungsfreigabe.
- Dieselbe bestätigte Tesla-Preisgrenze wie bisher verwenden, einschließlich
  negativer Preise. Direkt benachbarte günstige Intervalle zusammenfassen.
- Start, Ende und Preisbereich in Berliner Ortszeit anzeigen. Eine Preisänderung
  oder Änderung der Preisgrenze aktualisiert die Anzeige.
- Fehlende morgige Preise und veraltete Daten ausdrücklich kennzeichnen.
- Keine nicht veröffentlichten Preise, Energiemengen oder garantierte
  Zielerreichung erfinden. Diese Ansicht beschreibt Preisgelegenheiten.

## Erinnerung

- Standardvorlauf 60 Minuten; Vorlauf und Erinnerungsfreigabe in HA einstellbar.
- Eine allgemeine Ansteckerinnerung in HA und auf dem Pixel 8 Pro, wenn ein
  günstiges Fenster innerhalb des Vorlaufs beginnt und der Tesla nach aktuellen
  Wallboxdaten sicher abgesteckt ist. Kein Aufwecken zur Ladestandsabfrage.
- Beispiel: „Ab 18:00 Uhr beginnt ein günstiges Ladefenster bis 21:00 Uhr.
  Wenn du laden möchtest, steck deinen Tesla an.“ Preise aus dem Fenster ergänzen.
- Die Erinnerung behauptet keinen Ladebedarf anhand eines alten Ladestands.
  Die Fenster bleiben auch sichtbar, wenn das Fahrzeug sein Ladeziel bereits hat.
- Pro Fenster einmal erinnern; stabile Kennung aus dem ursprünglichen Beginn,
  mit gespeichertem Benachrichtigungsstand gegen Wiederholungen nach Neustarts.
- Bei Neustart oder neuen Preisen innerhalb der Vorlaufzeit einmal nachholen,
  solange das Fenster noch nicht begonnen hat. Keine Erinnerung nach Beginn.
- Keine Ansteckerinnerung bei angestecktem Fahrzeug, unbekanntem/veraltetem
  Steckerstatus oder ungültigen/veralteten Preisen.
- HA-Meldung und Handy-Mitteilung erhalten eine feste Kennung, sodass dieselbe
  Erinnerung ersetzt werden kann. Eine Empfängeränderung ist eine ausdrückliche
  Konfiguration; es gibt keinen Versand an alle Geräte.

## Prüfen und Einspielen

Lokal Preisgrenzen, negative Preise, zusammenhängende Fenster, Uhrzeitwechsel,
unvollständige Horizonte, Ablauf, veralteten Steckerstatus und Neustart-Deduplizierung
mit simulierten Daten prüfen. Bestehende Ladeplanung und Ausgänge dürfen sich
nicht verändern. Echte Ladeversuche finden ausschließlich gemeinsam statt.

Beim Einspielen bestehende Gerätezuordnungen, Zugangsdaten, lokale Anpassungen
und HA-Ansichten erhalten. Änderungen sichern und die native HA-Konfiguration
vor einem Neustart prüfen. Keine Test-Pushnachricht ohne vorherige Ankündigung;
die eingerichteten Erinnerungen senden danach entsprechend der gewählten Regeln.
