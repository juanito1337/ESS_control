"""Exercise the shipped MQTT/card templates and the automation's action decisions."""

from ast import literal_eval
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import unittest

import yaml

from ha_template_env import render_template


ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 11, 29, 16, 0, tzinfo=timezone.utc)
SENSOR = "sensor.ess_tesla_price_opportunities"
ENABLED = "input_boolean.ess_tesla_price_reminder_enabled"
LEAD = "input_number.ess_tesla_price_reminder_lead_minutes"
HA_HISTORY = "input_text.ess_tesla_price_reminder_ha_history"
PHONE_HISTORY = "input_text.ess_tesla_price_reminder_phone_history"
HA_NOTIFY = "persistent_notification.create"
PHONE_NOTIFY = "notify.mobile_app_pixel_8_pro"


def iso(time):
    return time.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def window(start, end, minimum=-0.045, maximum=0.218):
    return {
        "id": f"ts-{round(start.timestamp() * 1000)}",
        "start": iso(start),
        "end": iso(end),
        "min_price_eur_per_kwh": minimum,
        "max_price_eur_per_kwh": maximum,
    }


def status(observed=NOW, windows=None, coverage=None, **envelope):
    slot_start = observed.replace(minute=observed.minute // 15 * 15, second=0, microsecond=0)
    if windows is None:
        windows = [window(slot_start + timedelta(hours=1), slot_start + timedelta(hours=3))]
    return {
        "schema_version": 1,
        "observed_at": iso(observed),
        "plan_status": "PLAN_INVALID",
        "availability": "offline",
        "telemetry_availability": "online",
        "telemetry_age_s": 0,
        "ev_connected": False,
        "ev_price_opportunities": {
            "schema_version": 1,
            "state": "READY" if windows else "NO_CHEAP_WINDOW",
            "observed_at": iso(observed),
            "fetched_at": iso(observed - timedelta(minutes=10)),
            "valid_until": iso(observed + timedelta(minutes=10)),
            "coverage_end": iso(coverage or slot_start + timedelta(hours=6)),
            "price_limit_eur_per_kwh": 0.225,
            "windows": windows,
        },
        **envelope,
    }


def read_yaml(filename):
    path = ROOT / filename
    if not path.is_file():
        raise AssertionError(f"Missing shipped YAML: {filename}")
    return yaml.safe_load(path.read_text(encoding="utf-8"))


class TeslaPriceReminderTests(unittest.TestCase):
    def setUp(self):
        self.package = read_yaml("tesla-price-reminder-package.yaml")
        (self.sensor,) = self.package["mqtt"]["sensor"]
        (self.automation,) = self.package["automation"]
        self.states = {ENABLED: "on", LEAD: "60", HA_HISTORY: "", PHONE_HISTORY: ""}
        self.attributes = {}
        self.clock = NOW

    def receive(self, payload):
        self.states[SENSOR] = self.render(self.sensor["value_template"], value_json=payload)
        attrs = self.render(self.sensor["json_attributes_template"], value_json=payload)
        self.attributes[SENSOR] = json.loads(attrs)

    def render(self, template, variables=None, **kwargs):
        # Inject the action variables as fixture data. YAML control flow and every
        # condition, message and helper value still come from the shipped package.
        if variables:
            initializer = "".join(
                "{% set " + name + " = " + json.dumps(json.dumps(value)) + " | from_json %}"
                for name, value in variables.items()
            )
            template = initializer + template
        return render_template(
            template, states=self.states, attributes=self.attributes, now=self.clock, **kwargs
        ).strip()

    def card(self):
        cards = read_yaml("tesla-price-reminder-cards.yaml")["cards"]
        (markdown,) = [card for card in cards if card["type"] == "markdown"]
        return self.render(markdown["content"])

    def evaluate(self, after_action=None):
        # Tiny interpreter for this package's sequential subset of HA actions.
        # Emulate native result conversion and helper effects, never call services.
        variables = {}
        calls = []

        def render_data(value):
            if isinstance(value, dict):
                return {key: render_data(item) for key, item in value.items()}
            if isinstance(value, str) and ("{{" in value or "{%" in value):
                rendered = self.render(value, variables)
                try:
                    return literal_eval(rendered)
                except (SyntaxError, ValueError):
                    return rendered
            return value

        def condition(step):
            self.assertEqual(step["condition"], "template")
            return self.render(step["value_template"], variables).lower() == "true"

        def run(steps):
            for step in steps:
                if "variables" in step:
                    for name, template in step["variables"].items():
                        variables[name] = literal_eval(self.render(template, variables))
                elif "condition" in step:
                    if not condition(step):
                        break
                elif "if" in step:
                    if all(condition(item) for item in step["if"]):
                        run(step["then"])
                    else:
                        run(step.get("else", []))
                else:
                    action = step["action"]
                    self.assertIn(action, {"input_text.set_value", HA_NOTIFY, PHONE_NOTIFY})
                    data = render_data(step["data"])
                    calls.append((action, data))
                    if action == "input_text.set_value":
                        self.assertIsInstance(data["value"], str, "HA's text helper must receive a string")
                        self.states[step["target"]["entity_id"]] = data["value"]
                    if after_action:
                        after_action(action)

        run(self.automation["actions"])
        notifications = [(action, data) for action, data in calls if action in {HA_NOTIFY, PHONE_NOTIFY}]
        self.assertEqual(len(notifications), len(dict(notifications)), "Each channel may run only once")
        return dict(notifications)

    def test_unplugged_invalid_plan_keeps_window_and_price_range_visible(self):
        self.receive(status())
        self.assertEqual(self.sensor["default_entity_id"], SENSOR)
        self.assertEqual(self.sensor["state_topic"], "ess_control/cerbo/status")
        self.assertEqual(self.sensor["json_attributes_topic"], self.sensor["state_topic"])
        self.assertNotIn("availability_topic", self.sensor)
        self.assertIn("29.11. 18:00", self.card())
        self.assertIn("29.11. 20:00", self.card())
        self.assertIn("-0,045", self.card())
        self.assertIn("0,218", self.card())
        self.assertNotIn("belegter Abschnitt", self.card())
        self.assertIn("Preise für morgen fehlen", self.card())

    def test_confirmed_connection_does_not_hide_the_price_windows(self):
        self.receive(status(ev_connected=True))
        self.assertIn("29.11. 18:00", self.card())
        self.assertEqual(self.evaluate(), {})

    def test_partial_tomorrow_prices_are_identified(self):
        self.receive(status(coverage=NOW + timedelta(hours=12)))
        self.assertIn("Preise für morgen liegen nur teilweise vor", self.card())

    def test_ongoing_window_visible_and_never_due_even_at_exact_start(self):
        for elapsed in (0, 1):
            with self.subTest(elapsed=elapsed):
                self.clock = NOW + timedelta(seconds=elapsed)
                self.receive(status(windows=[window(NOW, NOW + timedelta(hours=1))]))
                self.assertIn("Läuft bereits · belegter Abschnitt 29.11. 17:00", self.card())
                self.assertEqual(self.evaluate(), {})

    def test_ongoing_window_labels_available_prices_across_the_rolling_horizon(self):
        self.clock = datetime(2026, 11, 29, 23, 0, tzinfo=timezone.utc)
        start = self.clock - timedelta(hours=8)
        end = self.clock + timedelta(hours=1)
        coverage = self.clock + timedelta(hours=48)
        ongoing = window(start, end)
        self.receive(status(observed=self.clock, windows=[ongoing], coverage=coverage))
        self.assertEqual(self.attributes[SENSOR]["windows"], [ongoing])
        self.assertIn(
            "Läuft bereits · belegter Abschnitt 29.11. 16:00 CET bis 30.11. 01:00 CET"
            " · -0,045 bis 0,218 €/kWh",
            self.card(),
        )
        self.assertEqual(self.evaluate(), {})

    def test_price_horizon_rejects_window_history_or_future_coverage_over_50_hours(self):
        end = NOW + timedelta(hours=1)
        for start, coverage in (
            (NOW - timedelta(hours=50, minutes=15), NOW + timedelta(hours=2)),
            (NOW - timedelta(hours=2), NOW + timedelta(hours=50, minutes=15)),
        ):
            with self.subTest(start=start, coverage=coverage):
                self.receive(status(windows=[window(start, end)], coverage=coverage))
                self.assertEqual(self.attributes[SENSOR]["windows"], [])
                self.assertIn("veraltet", self.card())
                self.assertEqual(self.evaluate(), {})

    def test_price_validity_and_envelope_continue_aging_after_mqtt_receipt(self):
        for elapsed, expires in ((0, 0), (0, -1), (31, 600)):
            with self.subTest(elapsed=elapsed, expires=expires):
                self.clock = NOW
                payload = status()
                payload["ev_price_opportunities"]["valid_until"] = iso(NOW + timedelta(seconds=expires))
                self.receive(payload)
                self.clock += timedelta(seconds=elapsed)
                self.assertIn("veraltet", self.card())
                self.assertEqual(self.evaluate(), {})

    def test_stale_or_unconfirmed_plug_status_suppresses_both_channels(self):
        inputs = [
            {"ev_connected": None},
            {"ev_connected": 0},
            {"ev_connected": "false"},
            {"telemetry_availability": "offline"},
            {"telemetry_age_s": None},
            {"telemetry_age_s": "25"},
            {"telemetry_age_s": -1},
            {"telemetry_age_s": 31},
        ]
        for change in inputs:
            with self.subTest(change=change):
                self.receive(status(**change))
                self.assertIn("29.11. 18:00", self.card())
                self.assertEqual(self.evaluate(), {})
        self.receive(status(telemetry_age_s=25))
        self.clock += timedelta(seconds=6)
        self.assertEqual(self.evaluate(), {})

    def test_exact_effective_telemetry_age_boundary_is_accepted(self):
        self.receive(status(telemetry_age_s=24))
        self.clock += timedelta(seconds=6)
        self.assertEqual(set(self.evaluate()), {HA_NOTIFY, PHONE_NOTIFY})

    def test_freshness_excludes_future_and_mismatched_sensor_state(self):
        self.receive(status())
        self.states[SENSOR] = iso(NOW + timedelta(seconds=10))
        self.assertEqual(self.evaluate(), {})
        self.receive(status(observed=NOW + timedelta(seconds=10)))
        self.assertEqual(self.evaluate(), {})

    def test_lead_boundaries_and_disabled_setting(self):
        for minutes in (5, 60, 180):
            with self.subTest(minutes=minutes):
                self.states.update({LEAD: str(minutes), HA_HISTORY: "", PHONE_HISTORY: ""})
                start = NOW + timedelta(hours=3)
                rows = [window(start, start + timedelta(hours=1))]
                self.clock = start - timedelta(minutes=minutes, milliseconds=1)
                self.receive(status(observed=self.clock, windows=rows))
                self.assertEqual(self.evaluate(), {})
                self.clock += timedelta(milliseconds=1)
                self.receive(status(observed=self.clock, windows=rows))
                self.assertEqual(set(self.evaluate()), {HA_NOTIFY, PHONE_NOTIFY})
        self.clock = NOW
        for enabled, lead in (("off", "60"), ("unknown", "60"), ("on", "4"), ("on", "181")):
            with self.subTest(enabled=enabled, lead=lead):
                self.states.update({ENABLED: enabled, LEAD: lead, HA_HISTORY: "", PHONE_HISTORY: ""})
                self.receive(status())
                self.assertEqual(self.evaluate(), {})

    def test_restored_channel_histories_dedupe_across_refresh_and_rollback(self):
        self.receive(status())
        self.assertEqual(set(self.evaluate()), {HA_NOTIFY, PHONE_NOTIFY})
        restored_ha, restored_phone = self.states[HA_HISTORY], self.states[PHONE_HISTORY]
        self.states = {ENABLED: "on", LEAD: "60", HA_HISTORY: restored_ha, PHONE_HISTORY: restored_phone}
        same_window = window(NOW + timedelta(hours=1), NOW + timedelta(hours=2), -0.04, 0.2)
        self.clock = NOW - timedelta(seconds=10)
        self.receive(status(observed=self.clock, windows=[same_window]))
        self.clock = NOW
        self.assertEqual(self.evaluate(), {})
        self.states[PHONE_HISTORY] = ""
        self.assertEqual(set(self.evaluate()), {PHONE_NOTIFY})

    def test_new_earlier_window_is_due_after_later_window_was_attempted(self):
        self.receive(status())
        self.assertEqual(set(self.evaluate()), {HA_NOTIFY, PHONE_NOTIFY})
        added = window(NOW + timedelta(minutes=15), NOW + timedelta(minutes=30))
        self.receive(status(windows=[added]))
        messages = self.evaluate()
        self.assertEqual(set(messages), {HA_NOTIFY, PHONE_NOTIFY})
        self.assertIn("17:15", messages[PHONE_NOTIFY]["message"])
        self.assertEqual(self.evaluate(), {})

    def test_price_cancellation_removes_the_candidate(self):
        self.receive(status())
        self.receive(status(windows=[]))
        self.assertIn("Keine günstigen Tesla-Preisfenster", self.card())
        self.assertEqual(self.evaluate(), {})

    def test_temporary_price_cancellation_during_reservation_allows_a_later_send(self):
        self.receive(status())

        def cancel_after_reservation(action):
            if action == "input_text.set_value":
                self.receive(status(windows=[]))

        self.assertEqual(self.evaluate(cancel_after_reservation), {})
        self.assertEqual((self.states[HA_HISTORY], self.states[PHONE_HISTORY]), ("", ""))
        self.receive(status())
        self.assertEqual(set(self.evaluate()), {HA_NOTIFY, PHONE_NOTIFY})
        self.assertEqual(self.evaluate(), {})

    def test_price_correction_releases_only_the_unsent_channel_reservation(self):
        prior = window(NOW + timedelta(minutes=15), NOW + timedelta(minutes=30))
        corrected = window(NOW + timedelta(hours=1), NOW + timedelta(hours=2), minimum=-0.1)

        for helper, invoked_before_correction in ((HA_HISTORY, set()), (PHONE_HISTORY, {HA_NOTIFY})):
            with self.subTest(helper=helper):
                self.states.update({HA_HISTORY: "", PHONE_HISTORY: ""})
                self.receive(status(windows=[prior]))
                self.assertEqual(set(self.evaluate()), {HA_NOTIFY, PHONE_NOTIFY})
                previous = self.states[helper]
                self.receive(status())

                def correct_after_reservation(action):
                    if action == "input_text.set_value" and self.states[helper] != previous:
                        self.receive(status(windows=[corrected]))

                self.assertEqual(set(self.evaluate(correct_after_reservation)), invoked_before_correction)
                self.assertEqual(self.states[helper], previous)
                messages = self.evaluate()
                self.assertEqual(set(messages), {HA_NOTIFY, PHONE_NOTIFY} - invoked_before_correction)
                for data in messages.values():
                    self.assertIn("19:00", data["message"])
                    self.assertIn("-0,1 bis", data["message"])
                self.assertEqual(self.evaluate(), {})
                self.receive(status(windows=[prior]))
                self.assertEqual(self.evaluate(), {})

    def test_malformed_window_does_not_create_a_notification_or_leak_markup(self):
        good = window(NOW + timedelta(hours=1), NOW + timedelta(hours=2))
        for change in (
            {"id": "<script>alert(1)</script>"},
            {"end": iso(NOW)},
            {"min_price_eur_per_kwh": float("-inf")},
            {"max_price_eur_per_kwh": True},
            {"max_price_eur_per_kwh": 0.5},
            {"min_price_eur_per_kwh": 0.22},
        ):
            with self.subTest(change=change):
                self.receive(status(windows=[{**good, **change}], secret="<script>"))
                self.assertEqual(self.attributes[SENSOR].get("windows"), [])
                self.assertNotIn("<script>", json.dumps(self.attributes[SENSOR]))
                self.assertNotIn("<script>", self.card())
                self.assertEqual(self.evaluate(), {})

    def test_off_cadence_window_cannot_create_a_reminder(self):
        start = NOW + timedelta(minutes=30)
        shift = timedelta(milliseconds=1)
        for row in (
            window(start, start + timedelta(minutes=17)),
            window(start + shift, start + timedelta(minutes=15) + shift),
        ):
            with self.subTest(row=row):
                self.receive(status(windows=[row]))
                self.assertEqual(self.evaluate(), {})
                self.assertEqual(self.attributes[SENSOR]["windows"], [])

    def test_window_on_a_shifted_published_phase_is_valid(self):
        shift = timedelta(milliseconds=1)
        start = NOW + timedelta(minutes=30) + shift
        row = window(start, start + timedelta(minutes=15))
        self.receive(status(windows=[row], coverage=NOW + timedelta(hours=6) + shift))
        self.assertEqual(self.attributes[SENSOR]["windows"], [row])
        self.assertEqual(set(self.evaluate()), {HA_NOTIFY, PHONE_NOTIFY})

    def test_unmerged_adjacent_windows_do_not_create_multiple_reminder_opportunities(self):
        start = NOW + timedelta(minutes=15)
        boundary = NOW + timedelta(minutes=30)
        end = NOW + timedelta(minutes=45)
        self.receive(status(windows=[window(start, boundary), window(boundary, end)]))
        self.assertEqual(self.attributes[SENSOR]["windows"], [])
        self.assertEqual(self.evaluate(), {})

    def test_berlin_daylight_saving_fold_and_full_tomorrow_coverage(self):
        self.clock = datetime(2026, 10, 25, 0, 0, tzinfo=timezone.utc)
        tomorrow_end = datetime(2026, 10, 26, 23, 0, tzinfo=timezone.utc)
        start = self.clock + timedelta(minutes=15)
        end = start + timedelta(hours=1)
        self.receive(status(observed=self.clock, windows=[window(start, end)], coverage=tomorrow_end))
        self.assertIn("25.10. 02:15 CEST bis 25.10. 02:15 CET", self.card())
        self.assertNotIn("Preise für morgen", self.card())

    def test_history_is_bounded_and_eviction_preserves_dedupe_on_clock_rollback(self):
        self.clock = NOW - timedelta(hours=14)
        for _ in range(14):
            self.receive(status(observed=self.clock))
            self.assertEqual(set(self.evaluate()), {HA_NOTIFY, PHONE_NOTIFY})
            for helper in (HA_HISTORY, PHONE_HISTORY):
                self.assertLessEqual(len(self.states[helper]), 255)
            self.clock += timedelta(hours=1)
        self.clock = NOW - timedelta(hours=14)
        self.receive(status(observed=self.clock))
        self.assertEqual(self.evaluate(), {})

    def test_history_unavailable_or_damaged_only_blocks_its_channel(self):
        self.receive(status())
        self.states[HA_HISTORY] = "unavailable"
        self.states[PHONE_HISTORY] = "corrupt"
        self.assertEqual(self.evaluate(), {})
        self.states[HA_HISTORY] = ""
        self.assertEqual(set(self.evaluate()), {HA_NOTIFY})

    def test_failed_ha_history_readback_keeps_phone_and_allows_ha_retry(self):
        self.receive(status())

        def leave_ha_history_unchanged(action):
            if action == "input_text.set_value":
                self.states[HA_HISTORY] = ""

        self.assertEqual(set(self.evaluate(leave_ha_history_unchanged)), {PHONE_NOTIFY})
        self.assertEqual(self.states[HA_HISTORY], "")
        self.assertEqual(set(self.evaluate()), {HA_NOTIFY})

    def test_reservation_cleanup_preserves_an_independently_changed_history(self):
        self.receive(status())
        other_history = "v1:-1,1795978800000"

        def change_ha_history_after_write(action):
            if action == "input_text.set_value":
                self.states[HA_HISTORY] = other_history

        self.assertEqual(set(self.evaluate(change_ha_history_after_write)), {PHONE_NOTIFY})
        self.assertEqual(self.states[HA_HISTORY], other_history)

    def test_phone_destination_and_messages_use_only_the_selected_published_window(self):
        self.receive(status())
        messages = self.evaluate()
        self.assertEqual(set(messages), {HA_NOTIFY, PHONE_NOTIFY})
        self.assertEqual(messages[HA_NOTIFY]["notification_id"], "ess_tesla_price_reminder")
        phone_data = messages[PHONE_NOTIFY]["data"]
        self.assertEqual(phone_data["tag"], "ess_tesla_price_reminder")
        self.assertEqual(phone_data["clickAction"], "/ess-shadow/ess-shadow-preise")
        for data in messages.values():
            for text in ("18:00", "20:00", "-0,045", "0,218", "€/kWh", "Wenn du laden möchtest"):
                self.assertIn(text, data["message"])

    def test_only_reminder_settings_are_exposed_and_they_restore(self):
        for entity in (ENABLED, LEAD, HA_HISTORY, PHONE_HISTORY):
            domain, name = entity.split(".")
            self.assertNotIn("initial", self.package[domain][name])
        lead = self.package["input_number"][LEAD.split(".")[1]]
        self.assertEqual((lead["min"], lead["max"]), (5, 180))
        cards = read_yaml("tesla-price-reminder-cards.yaml")
        self.assertEqual(cards["type"], "vertical-stack")
        (controls,) = [card for card in cards["cards"] if card["type"] == "entities"]
        entities = [row["entity"] if isinstance(row, dict) else row for row in controls["entities"]]
        self.assertEqual(entities, [ENABLED, LEAD])
        triggers = self.automation["triggers"]
        self.assertIn({"trigger": "homeassistant", "event": "start"}, triggers)
        self.assertIn({"trigger": "time_pattern", "minutes": "/1"}, triggers)
        self.assertIn({"trigger": "state", "entity_id": [SENSOR, ENABLED, LEAD]}, triggers)


if __name__ == "__main__":
    unittest.main()
