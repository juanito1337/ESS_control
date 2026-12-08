"""Render the shipped native HA configuration for the optional live controls."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import unittest

import yaml

from ha_template_env import render_template


ROOT = Path(__file__).resolve().parents[1]
PREFIX = "ess_control/cerbo/tesla_auto"
STATUS_ENTITY = "sensor.ess_tesla_auto_status"
SWITCH_ENTITY = "switch.ess_tesla_auto_enabled"
STOP_ENTITY = "button.ess_tesla_auto_stop"
NOW = datetime(2026, 11, 22, 12, 30, 2, 345678, tzinfo=timezone.utc)
STATUS = {
    "schema_version": 1,
    "observed_at": "2026-11-22T12:30:00.000Z",
    "enabled": True,
    "plug_connected": True,
    "tariff_fetched_at": "2026-11-22T12:29:00.000Z",
    "phase": "RUNNING",
    "reason": "CHARGING_CONFIRMED",
    "commissioning_ready": True,
    "commissioning_blockers": [],
    "baseline_current_a": 6,
    "real_soc_pct": 45,
    "real_soc_observed_at": "2026-11-22T12:20:00.000Z",
    "estimated_soc_pct": 48.2,
    "target_soc_pct": 60,
    "actual_power_w": 4200,
    "planned_power_w": 4800,
    "delivered_kwh": 2.75,
    "remaining_kwh": 8.01,
    "planned_energy_kwh": 7.5,
    "partial_energy_kwh": 0.51,
    "next_start": "2026-11-22T13:30:00.000Z",
    "next_end": "2026-11-22T13:45:00.000Z",
    "current_interval_start": "2026-11-22T12:30:00.000Z",
    "current_interval_end": "2026-11-22T12:45:00.000Z",
    "stopped": False,
    "above_wish": True,
    "current_price_eur_per_kwh": 0.41,
    "wish_price_eur_per_kwh": 0.36,
    "next_price_eur_per_kwh": -0.08,
    "planned_cost_eur": -0.42,
    "deadline": "2026-11-22T18:00:00.000Z",
}


def read_yaml(name):
    path = ROOT / name
    if not path.is_file():
        raise AssertionError(f"Missing shipped YAML: home-assistant/{name}")
    return yaml.safe_load(path.read_text(encoding="utf-8"))


class TeslaAutoHomeAssistantTests(unittest.TestCase):
    def render(self, template, **kwargs):
        return render_template(template, now=kwargs.pop("now", NOW), **kwargs).strip()

    def entities(self):
        package = read_yaml("tesla-auto-package.yaml")
        self.assertEqual(len(package["mqtt"]["sensor"]), 1)
        (sensor,) = package["mqtt"]["sensor"]
        switches = [entity for group in package["template"] for entity in group.get("switch", [])]
        buttons = [entity for group in package["template"] for entity in group.get("button", [])]
        self.assertEqual([entity["default_entity_id"] for entity in switches], [SWITCH_ENTITY])
        self.assertEqual([entity["default_entity_id"] for entity in buttons], [STOP_ENTITY])
        self.assertEqual(sensor["default_entity_id"], STATUS_ENTITY)
        return sensor, switches[0], buttons[0]

    def sensor_attributes(self, sensor, payload, **kwargs):
        return json.loads(self.render(sensor["json_attributes_template"], value_json=payload, **kwargs))

    def entity_render(self, template, state, attributes, **kwargs):
        return self.render(
            template, states={STATUS_ENTITY: state},
            attributes={STATUS_ENTITY: attributes}, **kwargs,
        )

    def card_content(self):
        cards = read_yaml("tesla-auto-cards.yaml")
        self.assertEqual(cards["type"], "vertical-stack")
        return next(card["content"] for card in cards["cards"] if card["type"] == "markdown")

    def test_each_operator_action_publishes_only_one_fresh_nonretained_command(self):
        _, switch, button = self.entities()
        for operation, controls in (
            ("ENABLE", switch["turn_on"]),
            ("DISABLE", switch["turn_off"]),
            ("STOP", button["press"]),
        ):
            with self.subTest(operation=operation):
                (publish,) = controls
                self.assertEqual(publish["action"], "mqtt.publish")
                data = publish["data"]
                self.assertEqual(data["topic"], f"{PREFIX}/command")
                self.assertIs(data["retain"], False)
                self.assertEqual(data["qos"], 1)
                ids = set()
                for seconds in (0, 0, 2):
                    payload = json.loads(self.render(data["payload"], now=NOW + timedelta(seconds=seconds)))
                    self.assertEqual(set(payload), {"schema_version", "action", "requested_at", "request_id"})
                    self.assertIs(type(payload["schema_version"]), int)
                    self.assertEqual(payload["schema_version"], 1)
                    self.assertEqual(payload["action"], operation)
                    self.assertEqual(payload["requested_at"], f"2026-11-22T12:30:0{2 + seconds}.345Z")
                    self.assertRegex(payload["request_id"], r"^[0-9a-f]{32}$")
                    ids.add(payload["request_id"])
                self.assertEqual(len(ids), 3)

    def test_switch_tracks_controller_confirmations_only(self):
        sensor, switch, _ = self.entities()
        self.assertIs(switch["optimistic"], False)
        for enabled, expected in ((True, "on"), (False, "off")):
            with self.subTest(enabled=enabled):
                payload = {**STATUS, "enabled": enabled}
                state = self.render(sensor["value_template"], value_json=payload)
                attributes = self.sensor_attributes(sensor, payload)
                self.assertEqual(self.entity_render(switch["state"], state, attributes), expected)
                self.assertEqual(self.entity_render(switch["availability"], state, attributes), "True")

    def test_expired_or_invalid_status_is_unavailable(self):
        sensor, switch, _ = self.entities()
        self.assertEqual(sensor["expire_after"], 25)
        for key in ("state_topic", "json_attributes_topic", "availability_topic"):
            self.assertEqual(sensor[key], f"{PREFIX}/status")
        for bad in (
            None, [], "bad", {}, {**STATUS, "schema_version": True}, {**STATUS, "schema_version": 2},
            {**STATUS, "enabled": "true"}, {**STATUS, "enabled": 1},
            {**STATUS, "observed_at": "2026-11-22T12:29:00.000Z"},
            {**STATUS, "observed_at": "2026-11-22T12:31:00.000Z"},
            {**STATUS, "observed_at": "2026-11-22T12:30:00.000"},
            {**STATUS, "observed_at": "2026-02-30T12:30:00.000Z"},
        ):
            with self.subTest(bad=bad):
                self.assertEqual(self.render(sensor["availability_template"], value_json=bad), "offline")
                self.assertEqual(self.sensor_attributes(sensor, bad), {})
        self.assertEqual(self.render(sensor["availability_template"], value_json=STATUS), "online")
        for state in ("unavailable", "unknown", "2026-11-22T12:29:00.000Z"):
            with self.subTest(state=state):
                self.assertEqual(self.entity_render(switch["availability"], state, STATUS), "False")
                self.assertEqual(self.entity_render(switch["state"], state, STATUS), "unknown")
                card = self.entity_render(self.card_content(), state, STATUS)
                self.assertIn("Stoppstatus unbekannt", card)
                self.assertNotIn("48.2", card)

    def test_unknown_errors_and_unknown_fields_never_reach_attributes_or_card(self):
        sensor, _, _ = self.entities()
        leaked = "<script>server exception and private detail</script>"
        payload = {
            **STATUS, "phase": leaked, "reason": leaked, "credential": leaked,
            "commissioning_ready": False, "commissioning_blockers": [
                "INDEPENDENT_STOP_UNCONFIRMED", leaked, {"invalid": leaked},
            ],
            "actual_power_w": float("inf"), "estimated_soc_pct": 1000,
            "real_soc_pct": "45", "above_wish": "true", "stopped": "false",
            "next_start": leaked,
        }
        attributes = self.sensor_attributes(sensor, payload)
        self.assertEqual(attributes["phase"], "UNKNOWN")
        self.assertEqual(attributes["reason"], "UNKNOWN")
        self.assertEqual(attributes["commissioning_blockers"], ["INDEPENDENT_STOP_UNCONFIRMED"])
        self.assertNotIn("credential", attributes)
        for key in ("actual_power_w", "estimated_soc_pct", "real_soc_pct", "above_wish", "stopped", "next_start"):
            self.assertIsNone(attributes[key], key)
        card = self.entity_render(self.card_content(), STATUS["observed_at"], attributes)
        self.assertNotIn(leaked, card)
        self.assertIn("Unbekannter Betriebsgrund", card)
        self.assertIn("Unabhängiger Stopp", card)

    def test_card_keeps_actual_measurements_and_estimates_separate(self):
        sensor, _, _ = self.entities()
        attributes = self.sensor_attributes(sensor, STATUS)
        self.assertEqual(attributes["real_soc_pct"], 45)
        self.assertEqual(attributes["real_soc_observed_at"], "2026-11-22T12:20:00.000Z")
        self.assertEqual(attributes["estimated_soc_pct"], 48.2)
        card = self.entity_render(self.card_content(), STATUS["observed_at"], attributes)
        self.assertIn("Gemessen (Tesla Fleet)** 45", card)
        self.assertIn("22.11.2026 13:20", card)
        self.assertIn("Geschätzt aus Wallboxenergie** 48.2", card)
        self.assertIn("4.2 kW", card)
        self.assertIn("4.8 kW", card)
        self.assertIn("2.75 kWh", card)
        self.assertIn("7.5 kWh", card)
        self.assertIn("0.51 kWh", card)
        self.assertIn("22.11.2026 14:30", card)
        self.assertIn("22.11.2026 14:45", card)
        self.assertIn("0.41 €/kWh", card)
        self.assertIn("Über Wunschpreis", card)
        self.assertNotIn("Unbekannter Betriebsgrund", card)
        self.assertNotIn("Stopp bestätigt", card)
        missing_sample = self.sensor_attributes(sensor, {**STATUS, "real_soc_observed_at": None})
        no_sample_card = self.entity_render(self.card_content(), STATUS["observed_at"], missing_sample)
        self.assertIn("Gemessen (Tesla Fleet)** —", no_sample_card)
        self.assertIn("Geschätzt aus Wallboxenergie** 48.2", no_sample_card)

    def test_projected_cost_and_next_price_come_from_the_controller_plan(self):
        sensor, _, _ = self.entities()
        attributes = self.sensor_attributes(sensor, STATUS)
        card = self.entity_render(self.card_content(), STATUS["observed_at"], attributes)
        self.assertEqual(attributes.get("planned_cost_eur"), -0.42)
        self.assertIn("Geplante Kosten** -0.42 €", card)
        self.assertIn("Tarif nächstes Intervall** -0.08 €/kWh", card)
        self.assertIn("Ziel-Ladestand** 60.0 %", card)
        self.assertIn("Aktueller Tarif** 0.41 €/kWh", card)
        running_cycle = self.sensor_attributes(sensor, {
            **STATUS, "next_start": STATUS["observed_at"], "next_end": STATUS["current_interval_end"],
        })
        ongoing = self.entity_render(self.card_content(), STATUS["observed_at"], running_cycle)
        self.assertIn("Geplanter Ladeabschnitt jetzt** 22.11.2026 13:30 bis", ongoing)
        self.assertIn("Tarif dieses Ladeabschnitts** -0.08 €/kWh", ongoing)

    def test_cycle_rows_include_each_disjoint_interval_and_only_allowlisted_quantities(self):
        sensor, _, _ = self.entities()
        rows = [
            {"start": STATUS["next_start"], "end": STATUS["next_end"], "energy_kwh": 1.2,
             "price_eur_per_kwh": -0.1, "cost_eur": -0.12, "above_wish_kwh": 0},
            {"start": "2026-11-22T15:00:00.000Z", "end": "2026-11-22T15:15:00.000Z", "energy_kwh": 1.15,
             "price_eur_per_kwh": 0.4, "cost_eur": 0.46, "above_wish_kwh": 1.15},
        ]
        attrs = self.sensor_attributes(sensor, {**STATUS, "cycles": [{**rows[0], "private": "hide"}, rows[1]]})
        self.assertEqual(attrs.get("cycles"), rows)
        card = self.entity_render(self.card_content(), STATUS["observed_at"], attrs)
        for label in ["14:30 bis", "16:00 bis", "-0.12 €", "0.46 €", "1.15 kWh über Wunschpreis"]:
            self.assertIn(label, card)

    def test_plug_status_and_tariff_age_are_based_on_reported_source_data(self):
        sensor, _, _ = self.entities()
        for plugged_in, expected in (
            (True, "Angesteckt"), (False, "Abgesteckt"), (None, "Unbekannt"),
        ):
            with self.subTest(plugged_in=plugged_in):
                payload = {**STATUS, "plug_connected": plugged_in}
                card = self.entity_render(self.card_content(), STATUS["observed_at"],
                                          self.sensor_attributes(sensor, payload))
                self.assertIn(f"Steckverbindung** {expected}", card)
                self.assertIn("Preisstand** 22.11.2026 13:29 · 62 s alt", card)
        invalid = self.sensor_attributes(sensor, {**STATUS, "tariff_fetched_at": STATUS["next_start"]})
        self.assertIn("tariff_fetched_at", invalid)
        self.assertIsNone(invalid["tariff_fetched_at"])

    def test_stopped_is_only_shown_when_confirmed_by_controller(self):
        for phase, stopped, label in (
            ("IDLE", True, "Stopp bestätigt"),
            ("IDLE", None, "Stoppstatus unbekannt"),
            ("STOPPING", True, "Stoppstatus unbekannt"),
            ("STARTING", True, "Stoppstatus unbekannt"),
        ):
            with self.subTest(phase=phase, stopped=stopped):
                payload = {**STATUS, "phase": phase, "reason": "EXTERNAL_STOP", "enabled": False,
                           "stopped": stopped, "actual_power_w": 0}
                sensor, _, _ = self.entities()
                card = self.entity_render(self.card_content(), STATUS["observed_at"],
                                          self.sensor_attributes(sensor, payload))
                self.assertIn(label, card)
                self.assertIn("Manueller Stopp", card)
                self.assertIn("0.0 kW", card)

    def test_cards_offer_only_auto_controls_and_existing_preview_has_no_command_path(self):
        cards = read_yaml("tesla-auto-cards.yaml")["cards"]
        control_cards = [card for card in cards if card["type"] != "markdown"]
        (enable_card, stop_card) = control_cards
        self.assertEqual(enable_card["type"], "entities")
        rows = [entry if isinstance(entry, str) else entry["entity"] for entry in enable_card["entities"]]
        self.assertEqual(rows, [SWITCH_ENTITY])
        self.assertEqual(stop_card["type"], "button")
        self.assertEqual(stop_card["entity"], STOP_ENTITY)
        self.assertEqual(stop_card["tap_action"]["perform_action"], "button.press")
        self.assertEqual(stop_card["tap_action"]["target"]["entity_id"], STOP_ENTITY)
        self.assertEqual(stop_card["hold_action"], {"action": "none"})
        self.assertEqual(stop_card["double_tap_action"], {"action": "none"})
        preview = read_yaml("tesla-preview-button.yaml")["tap_action"]["perform_action"]
        self.assertEqual(preview, "script.ess_tesla_preview_neu_planen")
        scripts = read_yaml("ess-shadow-package.yaml")["script"]
        self.assertEqual(scripts[preview.removeprefix("script.")]["sequence"], [
            {"action": "ess_tesla_soc.refresh_preview"},
        ])


if __name__ == "__main__":
    unittest.main()
