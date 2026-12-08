# Günstige Tesla-Preisfenster und Erinnerung

Die Ansicht zeigt veröffentlichte Tibber-Preisfenster auch bei abgestecktem
Tesla. Maßgeblich ist **Maximaler Ladepreis Tesla** in Home Assistant.
Benachbarte günstige Tarifintervalle erscheinen als ein Fenster mit Beginn,
Ende und Preisbereich. Bereits laufende Fenster bleiben bis zu ihrem Ende
sichtbar. **Läuft bereits · belegter Abschnitt** kennzeichnet die Zeitspanne
und den Preisbereich, die durch die verfügbaren Tarifdaten belegt sind. Die
vergangenen Tarifintervalle im Arbeitsspeicher reichen höchstens 50 Stunden
zurück. Lücken in den Quelldaten oder ein Neustart des
Shadow-Publishers können den belegten Abschnitt verkürzen. Nicht
veröffentlichte morgige Preise werden nicht ergänzt.

Unter **Tesla-Ansteckerinnerung** lassen sich die Erinnerungen einschalten
und der Vorlauf einstellen. Vorgesehen sind beim ersten Einrichten **60 Minuten**;
spätere Änderungen bleiben nach einem HA-Neustart erhalten.

Eine Erinnerung erscheint in Home Assistant und auf dem eingerichteten
Pixel 8 Pro, wenn ein günstiges Fenster innerhalb des Vorlaufs beginnt und
aktuelle Wallboxdaten den Tesla als abgesteckt melden. Bei fehlenden oder
veralteten Preisen beziehungsweise unbekanntem Steckerstatus wird nicht erinnert.
Pro Fenster und Kanal gibt es einen gespeicherten Benachrichtigungsstand.
Ändern sich die Preise oder der Steckerstatus vor dem Versand, kann eine
übersprungene Erinnerung nachgeholt werden, sobald die Bedingungen wieder
erfüllt sind und das Fenster noch bevorsteht.
Nach einem Neustart kann ein noch bevorstehendes Fenster einmal nachgeholt werden.
Ein bereits begonnenes Fenster löst keine nachträgliche Erinnerung aus.

Die Erinnerung beschreibt eine Preisgelegenheit. Sie berechnet keinen
Ladebedarf aus einem alten Ladestand und schaltet keine Ladung ein.
Ladeautomatik und beaufsichtigter Wallbox-Test bleiben deaktiviert.

## Einspielen

1. Bestehende Node-RED- und HA-Konfiguration sichern. Beim Shadow-Update
   Gerätezuordnungen, lokale Einstellungen und Zugangsdaten erhalten.
   Die neue Preisfensterberechnung liegt nur im lesenden Shadow-Publisher.
2. `home-assistant/tesla-price-reminder-package.yaml` nach
   `/config/packages/tesla_price_reminder.yaml` und
   `home-assistant/custom_templates/tesla_price_reminder.jinja` nach
   `/config/custom_templates/tesla_price_reminder.jinja` übernehmen.
3. Bei der vorhandenen expliziten Paketliste unter `homeassistant.packages`
   ergänzen: `tesla_price_reminder: !include packages/tesla_price_reminder.yaml`.
   Eine vorhandene `homeassistant`- oder `packages`-Zuordnung weiterverwenden.
4. Native Home-Assistant-Konfigurationsprüfung durchführen, danach HA neu starten.
   Die drei bisher vorhandenen Automatik-Entitäten bleiben davon unabhängig.
5. Das YAML aus `home-assistant/tesla-price-reminder-cards.yaml` als zusätzliche
   manuelle Karte unter **Preise & Ladeplan** hinzufügen. Bestehende Karten erhalten.
6. Nur beim ersten Einrichten die neuen Helfer auf **60 Minuten** und
   **Erinnerungen ein** stellen sowie die neuen Benachrichtigungshistorien
   mit einer leeren Zeichenfolge initialisieren. Bestehende Helferwerte erhalten.
   Der Installer führt keine Benachrichtigungs- oder Ladeaktion aus.

Der Push-Empfänger ist `notify.mobile_app_pixel_8_pro`. Die Erinnerung wird
nicht an andere angemeldete Geräte versandt. Für ein anderes Handy muss dieser
Empfänger ausdrücklich angepasst werden. Die Benachrichtigungsaktion bestätigt
eine Versandanforderung; die Anzeige auf dem Handy hängt von dessen App- und
Benachrichtigungseinstellungen ab.

## Entfernen

Zunächst den Erinnerungsschalter ausschalten. Danach nur die ergänzte Karte,
die neue Paketzuordnung und die beiden neuen Dateien entfernen. Die bestehende
Shadow-/Automatik-Konfiguration, MQTT-Verbindung und aufgezeichneten Messwerte
erhalten. HA-Konfiguration prüfen und neu laden beziehungsweise neu starten.

## Prüfung

Die Entwicklung prüft Fensterbildung, Preis- und Uhrzeitgrenzen, Datenablauf,
Steckerstatus und Erinnerungsentscheidungen mit simulierten Daten und den echten
ausgelieferten Jinja-/YAML-Dateien. Native Konfigurationsprüfung, Installation
und ein tatsächlicher Push-Versand sind getrennte Prüfschritte und werden im
Auslieferungsbericht ausdrücklich ausgewiesen. Es gibt keine unbeaufsichtigten
Ladeversuche an der Anlage.
