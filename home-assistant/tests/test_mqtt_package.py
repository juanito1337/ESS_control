"""Contract and behavioral tests of the shipped MQTT display sensors.

These render the actual YAML templates with a deliberately limited HA model;
they do not validate an installed Home Assistant or simulate MQTT delivery.
"""

from copy import deepcopy
from datetime import datetime
import importlib
import json
from pathlib import Path
import unittest
from zoneinfo import ZoneInfo

import yaml


ROOT = Path(__file__).resolve().parents[1]
PREFIX = "ess_control/cerbo"
IDS = {
    "status", "plan", "process", "ev_power", "session_energy",
    "battery_soc", "min_soc", "current_price",
}
FIELDS = {
    "ev_power": "ev_power_kw", "session_energy": "ev_session_energy_kwh",
    "battery_soc": "battery_soc", "min_soc": "min_soc",
    "current_price": "current_price_eur_per_kwh",
}
STATUS = {
    "schema_version": 1, "observed_at": "2026-11-07T12:00:00.000Z",
    "availability": "online", "telemetry_availability": "online",
    "plan_status": "PLAN_VALID", "reason": "CHEAPEST_BELOW_CAP",
    "ev_power_kw": 4.2, "ev_session_energy_kwh": 2.75,
    "battery_soc": 64, "min_soc": 20, "current_price_eur_per_kwh": 0.123456,
    "telemetry_age_s": 1, "price_age_s": 12,
}


class MqttPackageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        package_path = ROOT / "ess-shadow-package.yaml"
        if not package_path.is_file():
            raise AssertionError("Missing shipped package: home-assistant/ess-shadow-package.yaml")
        cls.package = yaml.safe_load(package_path.read_text(encoding="utf-8"))
        cls.sensors = cls.package["mqtt"]["sensor"]
        cls.by_name = {
            sensor["unique_id"].removeprefix("ess_shadow_"): sensor
            for sensor in cls.sensors
        }
        cls.render_template = staticmethod(importlib.import_module("ha_template_env").render_template)

    def render(self, name, payload, key="value_template"):
        return self.render_template(self.by_name[name][key], value_json=payload).strip()

    def test_exact_eight_stable_sensor_ids(self):
        self.assertEqual(len(self.sensors), 8)
        self.assertEqual(set(self.by_name), IDS)
        self.assertEqual(len({s["unique_id"] for s in self.sensors}), 8)
        for name, sensor in self.by_name.items():
            self.assertEqual(sensor["default_entity_id"], f"sensor.ess_shadow_{name}")

    def test_sensors_only_subscribe_and_recorder_exclusion_remains_targeted(self):
        self.assertEqual(set(self.package), {"mqtt", "recorder", "script"})
        self.assertEqual(set(self.package['script']), {'ess_tesla_preview_neu_planen'})
        self.assertEqual(set(self.package["mqtt"]), {"sensor", "number", "switch"})
        allowed = {
            "name", "unique_id", "default_entity_id", "state_topic", "value_template",
            "json_attributes_topic", "json_attributes_template", "expire_after",
            "availability", "availability_topic", "availability_mode",
            "payload_available", "payload_not_available", "unit_of_measurement",
            "device_class", "state_class", "icon",
        }
        for sensor in self.sensors:
            self.assertFalse(set(sensor) - allowed)
            for key in ("state_topic", "json_attributes_topic", "availability_topic"):
                if key in sensor:
                    self.assertIn(sensor[key], {f"{PREFIX}/status", f"{PREFIX}/plan", f"{PREFIX}/availability"})
            for availability in sensor.get("availability", []):
                self.assertLessEqual(set(availability), {"topic", "value_template", "payload_available", "payload_not_available"})
                self.assertIn(availability["topic"], {f"{PREFIX}/status", f"{PREFIX}/availability"})
        self.assertEqual(self.package["recorder"], {
            "exclude": {"entities": ["sensor.ess_shadow_status", "sensor.ess_shadow_plan"]}
        })

    def test_two_bridges_alone_have_full_json_attributes(self):
        bridges = {name for name, s in self.by_name.items() if "json_attributes_topic" in s}
        self.assertEqual(bridges, {"status", "plan"})
        for name in bridges:
            sensor = self.by_name[name]
            self.assertEqual(sensor["json_attributes_topic"], f"{PREFIX}/{name}")
            payload = {"schema_version": 1, "reason": "SESSION_RESTART_UNCERTAIN", "cycles": [{"cost_eur": -1.2}]}
            output = self.render(name, payload, "json_attributes_template")
            self.assertEqual(json.loads(output), payload)
            self.assertEqual(json.loads(self.render(name, None, "json_attributes_template")), {})

    def test_expiry_is_receipt_based_and_process_is_not_a_heartbeat(self):
        for name, sensor in self.by_name.items():
            if name == "process":
                self.assertNotIn("expire_after", sensor)
                self.assertEqual(sensor["state_topic"], f"{PREFIX}/availability")
                self.assertNotIn("availability_topic", sensor)
                self.assertNotIn("availability", sensor)
                self.assertNotIn("value_template", sensor)
            else:
                self.assertEqual(sensor["expire_after"], 180 if name == "plan" else 30)
                self.assertEqual(sensor["state_topic"], f"{PREFIX}/plan" if name == "plan" else f"{PREFIX}/status")
                availability = sensor.get("availability", [{"topic": sensor.get("availability_topic")}])
                self.assertIn({"topic": f"{PREFIX}/availability"}, availability)

    def test_bridge_state_extraction_rejects_missing_invalid_or_changed_schema(self):
        self.assertEqual(self.render("status", STATUS), "2026-11-07T12:00:00.000Z")
        for plan_status in ("PLAN_VALID", "PLAN_PARTIAL", "PLAN_INVALID", "PLAN_INFEASIBLE"):
            self.assertEqual(self.render("plan", {"schema_version": 1, "status": plan_status}), plan_status)
        for payload in ({}, None, [], "bad", {"schema_version": 2}, {"schema_version": True}):
            for name in ("status", "plan"):
                with self.subTest(payload=payload, name=name):
                    self.assertEqual(self.render(name, payload), "unknown")
        for timestamp in (None, "", "bad", 123, [], {}, "2026-11-07T12:00:00"):
            self.assertEqual(self.render("status", {**STATUS, "observed_at": timestamp}), "unknown")
        for status in (None, "", "BAD", [], {}):
            self.assertEqual(self.render("plan", {"schema_version": 1, "status": status}), "unknown")

    def test_numeric_values_preserve_zero_and_negative_price(self):
        expected = {"ev_power": 4.2, "session_energy": 2.75, "battery_soc": 64, "min_soc": 20, "current_price": 0.123456}
        for name, number in expected.items():
            self.assertEqual(float(self.render(name, STATUS)), number)
            self.assertEqual(float(self.render(name, {**STATUS, FIELDS[name]: 0})), 0)
        self.assertEqual(float(self.render("current_price", {**STATUS, FIELDS["current_price"]: -0.234567})), -0.234567)

    def test_invalid_numeric_values_clear_to_none_instead_of_zero_or_old_success(self):
        for name, field in FIELDS.items():
            for value in (None, "", "oops", "0", True, False, [], {}, float("nan"), float("inf"), float("-inf")):
                with self.subTest(name=name, value=value):
                    self.assertEqual(self.render(name, {**STATUS, field: value}), "None")
            payload = deepcopy(STATUS)
            del payload[field]
            self.assertEqual(self.render(name, payload), "None")
            for bad in (None, [], "bad", {}, {**STATUS, "schema_version": 2}, {**STATUS, "schema_version": True}):
                self.assertEqual(self.render(name, bad), "None")
            if name != "current_price":
                self.assertEqual(self.render(name, {**STATUS, field: -1}), "None")
        for name in ("battery_soc", "min_soc"):
            self.assertEqual(self.render(name, {**STATUS, FIELDS[name]: 100.1}), "None")

    def test_telemetry_availability_is_scoped_and_price_remains_independent(self):
        for name in FIELDS:
            sensor = self.by_name[name]
            if name == "current_price":
                self.assertNotIn("availability", sensor)
                self.assertEqual(sensor["availability_topic"], f"{PREFIX}/availability")
                outage = {**STATUS, "availability": "offline", "telemetry_availability": "offline"}
                self.assertEqual(float(self.render(name, outage)), 0.123456)
                continue
            self.assertEqual(sensor["availability_mode"], "all")
            scope = next(a for a in sensor["availability"] if a["topic"] == f"{PREFIX}/status")
            for bad in (None, [], {}, {**STATUS, "schema_version": 2}, {**STATUS, "telemetry_availability": "offline"}, {**STATUS, "telemetry_availability": None}):
                self.assertEqual(self.render_template(scope["value_template"], value_json=bad).strip(), "offline")
            self.assertEqual(self.render_template(scope["value_template"], value_json=STATUS).strip(), "online")

    def test_units_and_classes_do_not_claim_session_lifetime_statistics(self):
        for name, unit in {"ev_power": "kW", "session_energy": "kWh", "battery_soc": "%", "min_soc": "%", "current_price": "EUR/kWh"}.items():
            self.assertEqual(self.by_name[name]["unit_of_measurement"], unit)
        self.assertEqual(self.by_name["ev_power"]["device_class"], "power")
        self.assertEqual(self.by_name["session_energy"]["device_class"], "energy")
        self.assertEqual(self.by_name["battery_soc"]["device_class"], "battery")
        self.assertNotIn("state_class", self.by_name["session_energy"])
        self.assertNotIn("device_class", self.by_name["current_price"])

    def test_undefined_json_does_not_raise_or_reuse_success(self):
        for name, sensor in self.by_name.items():
            if "value_template" in sensor:
                output = self.render_template(sensor["value_template"]).strip()
                self.assertEqual(output, "None" if name in FIELDS else "unknown")

    def test_shared_helper_states_attributes_time_and_defaults(self):
        now = datetime(2026, 11, 7, 13, 0, tzinfo=ZoneInfo("Europe/Berlin"))
        self.assertEqual(self.render_template(
            "{{ states('sensor.test') }}|{{ states('sensor.absent') }}|{{ state_attr('sensor.test', 'x') }}|{{ now().isoformat() }}",
            states={"sensor.test": "0"}, attributes={"sensor.test": {"x": 4}}, now=now),
            "0|unknown|4|2026-11-07T13:00:00+01:00")
        self.assertEqual(self.render_template(
            "{{ as_local(as_datetime('2026-07-01T12:00:00Z')).strftime('%d.%m.%Y %H:%M %z') }}|{{ 'bad' | float(none) }}|{{ is_number('nan') }}"),
            "01.07.2026 14:00 +0200|None|False")


if __name__ == "__main__":
    unittest.main()
