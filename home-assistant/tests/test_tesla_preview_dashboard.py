"""The explicit preview button requests data and displays a separate planning window."""

from copy import deepcopy
from datetime import timedelta
from pathlib import Path
import unittest

import yaml

from ha_template_env import render_template
from test_future_prices import NOW, fixture
from test_dashboard import STATUS, iso


ROOT = Path(__file__).resolve().parents[1]
CONTENT = "{% from 'ess_shadow.jinja' import snapshot %}{{ snapshot('ev_fallback') | trim }}"


def render(preview, now=NOW):
    status = fixture(now)
    status.update(ev_fallback_preview=preview, ev_max_price_eur_per_kwh=0.36)
    return render_template(CONTENT, attributes={STATUS: status},
                           states={STATUS: status['observed_at']}, now=now).strip()


def ready_preview():
    return {
        'state': 'BELOW_CAP', 'plugged_at': None, 'window_source': 'MANUAL',
        'window_started_at': iso(NOW - timedelta(seconds=20)),
        'deadline': iso(NOW + timedelta(hours=6) - timedelta(seconds=20)),
        'valid_until': iso(NOW + timedelta(seconds=20)),
        'vehicle_soc': 45, 'target_soc': 70,
        'soc_observed_at': iso(NOW - timedelta(seconds=10)),
        'last_soc_report': {'soc': 45, 'observed_at': iso(NOW - timedelta(seconds=10))},
        'required_kwh': 20.833, 'planned_kwh': 20.833,
        'missing_kwh': 0, 'above_cap_kwh': 0, 'cost_eur': 6.25,
        'cycles': [{'start': iso(NOW + timedelta(hours=1)),
                    'end': iso(NOW + timedelta(hours=3)),
                    'price_eur_per_kwh': 0.3, 'energy_kwh': 20.833,
                    'above_wish_price': False, 'power_kw': 10.4165}],
    }


class TeslaPreviewDashboardTests(unittest.TestCase):
    def test_native_button_only_runs_the_single_preview_refresh_script(self):
        package = yaml.safe_load((ROOT / 'ess-shadow-package.yaml').read_text())
        script = package['script']['ess_tesla_preview_neu_planen']
        self.assertEqual(script['mode'], 'single')
        self.assertEqual(script['sequence'], [{'action': 'ess_tesla_soc.refresh_preview'}])
        dashboard = yaml.safe_load((ROOT / 'ess-shadow-dashboard.yaml').read_text())
        buttons = [card for view in dashboard['views'] for section in view['sections']
                   for card in section['cards'] if card.get('type') == 'button']
        self.assertEqual(len(buttons), 1)
        button = buttons[0]
        self.assertEqual(button['name'], 'Vorschau ab jetzt neu planen')
        self.assertEqual(button['entity'], 'script.ess_tesla_preview_neu_planen')
        self.assertEqual(button['tap_action'], {
            'action': 'perform-action', 'perform_action': 'script.ess_tesla_preview_neu_planen',
        })
        self.assertEqual(button['hold_action'], {'action': 'none'})

    def test_pending_refresh_shows_progress_and_original_measurement_age(self):
        output = render({
            'state': 'REFRESHING_SOC', 'refresh_requested_at': iso(NOW - timedelta(seconds=5)),
            'refresh_expires_at': iso(NOW + timedelta(seconds=125)),
            'last_soc_report': {'soc': 45, 'observed_at': iso(NOW - timedelta(hours=9))},
        })
        self.assertIn('Ladestand wird abgefragt', output)
        self.assertIn('45 %', output)
        self.assertIn('Messzeit', output)
        self.assertIn('540 Min.', output)
        self.assertIn('Tesla-Wunschpreis übernommen', output)
        self.assertNotIn('| Start', output)

    def test_refresh_errors_are_actionable_and_do_not_display_raw_values(self):
        reasons = {
            'WAKE_UNAVAILABLE': 'Tesla-App',
            'FRESH_SOC_TIMEOUT': 'neuer Tesla-Messwert',
            'VEHICLE_DISCONNECTED': 'abgezogen',
            'VEHICLE_UNAVAILABLE': 'Wallbox',
            'REFRESH_FAILED': 'Abfrage',
            'MQTT_UNAVAILABLE': 'MQTT',
            'FLEET_RATE_LIMITED': 'begrenzt',
        }
        for reason, explanation in reasons.items():
            with self.subTest(reason=reason):
                output = render({'state': 'REFRESH_FAILED', 'refresh_reason': reason,
                                 'refresh_requested_at': iso(NOW - timedelta(seconds=60))})
                self.assertIn(explanation, output)
                self.assertNotIn('| Start', output)
        output = render({'state': 'REFRESH_FAILED', 'refresh_reason': 'SECRET_DO_NOT_RENDER'})
        self.assertNotIn('SECRET_DO_NOT_RENDER', output)
        self.assertIn('erneut', output)

    def test_failure_shows_actual_failure_time(self):
        output = render({'state': 'REFRESH_FAILED', 'refresh_reason': 'REFRESH_FAILED',
                         'refresh_requested_at': iso(NOW - timedelta(seconds=60)),
                         'refresh_failed_at': iso(NOW - timedelta(seconds=10))})
        self.assertIn('Fehlgeschlagen am 07.11.2026 23:59:40', output)

    def test_manual_window_with_unknown_physical_plug_time_can_display_a_plan(self):
        output = render(ready_preview())
        self.assertIn('Vorschau ab', output)
        self.assertIn('70 %', output)
        self.assertIn('20.833 kWh', output)
        self.assertIn('| Start', output)
        self.assertNotIn('ab Einstecken', output)

    def test_invalid_manual_anchor_cannot_display_cycles(self):
        for source, start in [('MANUAL', None), ('MANUAL', iso(NOW + timedelta(seconds=1))),
                              ('unexpected', iso(NOW - timedelta(seconds=10)))]:
            with self.subTest(source=source, start=start):
                preview = deepcopy(ready_preview())
                preview.update(window_source=source, window_started_at=start)
                output = render(preview)
                self.assertNotIn('| Start', output)
