# MQTT-Dashboards Implementation Plan

> Execute inline with superpowers:executing-plans; user approved implementation on 2026-12-09.

**Goal:** Ergänzung der vorhandenen Dashboards und zentrale Geräte-/Verfügbarkeitsübersicht.
**Architecture:** Native Lovelace-Karten, bestehende Ansichten erhalten; neue Diagnoseseiten und lesende Gerätedetails. MQTT-Konfiguration und Steuerungen bleiben unverändert.
**Tech Stack:** Home Assistant WebSocket API, Lovelace JSON, Markdown/Jinja.
**Spec:** Im Gespräch freigegebener Entwurf: Heizung, Außenlicht, ESS ergänzen; Geräteübersicht mit Verfügbarkeit und Verweisen; fehlende UVR-Daten kennzeichnen.

## Schritte
- [x] Aktuellen Stand von Dashboards, Geräte-/Entitätsregistrierung und Zuständen lesen.
- [x] Ergänzungen erstellen; alle aktivierten MQTT-Entitäten in Gerätedetails abdecken.
- [x] Templates auf Home Assistant rendern und Entitätsverweise prüfen.
- [x] Unmittelbaren Vorzustand privat sichern, unveränderte Ausgangskonfiguration prüfen, Dashboards speichern.
- [x] Konfiguration zurücklesen, bestehende Ansichten und vollständige Entitätsabdeckung prüfen.

## Grenzen
Zustandsverfügbarkeit ist kein Nachweis aktueller Nachrichten. Deaktivierte Geräte nicht aktivieren. Vorhandene fehlende UVR-Referenzen erhalten und kennzeichnen. Keine Service-Aufrufe, MQTT-Befehle, Geräteaktionen oder Änderungen an der Ladeautomatik. Native Karten brauchen keine zusätzlichen Frontend-Abhängigkeiten.

## Ergebnis
Vier Dashboards gespeichert und vollständig zurückgelesen. 40 dynamische Gerätetemplates erfolgreich auf HA gerendert. Alle 367 aktivierten MQTT-Entitäten abgedeckt. Bestehende Ansichten bis auf die zwei ergänzten UVR-Hinweise unverändert. Kein Browser-Sichttest; Gerätekommunikation wurde nicht verändert. Private Vorher-/Nachher-Sicherungen unter `private-backups/ha-dashboards-20261209/`.
