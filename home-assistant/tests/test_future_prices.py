"""Render the shipped price cards with deterministic status payloads and clock."""
from datetime import datetime, timedelta
from pathlib import Path
import unittest

import yaml

from ha_template_env import render_template


STATUS = 'sensor.ess_shadow_status'
NOW = datetime.fromisoformat('2026-11-07T22:59:50+00:00')
UNAVAILABLE = 'Strompreise nicht verfügbar oder veraltet.'
TODAY_EMPTY = 'Heute keine bevorstehenden Preisintervalle.'
TOMORROW_EMPTY = 'Für morgen sind noch keine Preisintervalle veröffentlicht.'


def fixture(now=NOW):
    return dict(schema_version=1, observed_at=now.isoformat(), price_age_s=2,
                availability='offline', plan_status='PLAN_INVALID',
                price_horizon=dict(start='2026-11-07T23:00:00Z', interval_minutes=15,
                                   prices=[-0.07, 0, 0.85], valid_until='2026-11-07T23:05:00Z'))


class FuturePricesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        dashboard = yaml.safe_load((Path(__file__).resolve().parents[1] / 'ess-shadow-dashboard.yaml').read_text())
        cls.view = next((view for view in dashboard['views'] if view['path'] == 'ess-shadow-preise'), {})
        cls.cards = {card['title']: card for section in cls.view.get('sections', [])
                     for card in section['cards'] if card['type'] == 'markdown'}

    def render(self, title, status, *, now=NOW, state=None):
        self.assertIn(title, self.cards)
        return render_template(self.cards[title]['content'], attributes={STATUS: status},
                               states={STATUS: status['observed_at'] if state is None else state},
                               now=now).strip()

    def test_native_price_view_only_subscribes_to_status(self):
        self.assertEqual(self.view.get('title'), 'Strompreise')
        self.assertEqual(self.view.get('type'), 'sections')
        self.assertEqual(set(self.cards), {'Heute', 'Morgen'})
        for card in self.cards.values():
            self.assertEqual(card['entity_id'], [STATUS])

    def test_published_totals_use_berlin_day_even_if_plan_is_invalid(self):
        status = fixture()
        self.assertEqual(self.render('Heute', status), TODAY_EMPTY)
        tomorrow = self.render('Morgen', status)
        self.assertEqual(tomorrow.splitlines(), [
            '| Start (Berlin) | Ende (Berlin) | EUR/kWh |',
            '| --- | --- | ---: |',
            '| 08.11.2026 00:00 +0100 | 08.11.2026 00:15 +0100 | -0.070000 |',
            '| 08.11.2026 00:15 +0100 | 08.11.2026 00:30 +0100 | 0.000000 |',
            '| 08.11.2026 00:30 +0100 | 08.11.2026 00:45 +0100 | 0.850000 |',
        ])

    def test_today_only_hourly_prices_and_the_final_current_slot(self):
        now = datetime.fromisoformat('2026-11-07T21:59:40+00:00')
        status = fixture(now)
        status['price_horizon'] = dict(start='2026-11-07T22:00:00Z', interval_minutes=60,
                                       prices=[0.22], valid_until='2026-11-07T22:05:00Z')
        self.assertIn('| 07.11.2026 23:00 +0100 | 08.11.2026 00:00 +0100 | 0.220000 |',
                      self.render('Heute', status, now=now))
        self.assertEqual(self.render('Morgen', status, now=now), TOMORROW_EMPTY)
        status['price_horizon'].update(prices=[], valid_until='2026-11-07T22:00:00Z')
        self.assertEqual(self.render('Heute', status, now=now), TODAY_EMPTY)
        self.assertEqual(self.render('Morgen', status, now=now), TOMORROW_EMPTY)

    def test_fall_back_rows_use_absolute_time_and_distinct_offsets(self):
        now = datetime.fromisoformat('2026-10-25T00:10:00+00:00')
        status = fixture(now)
        status['price_horizon'] = dict(start='2026-10-25T02:15:00+02:00', interval_minutes=15,
                                       prices=[0.1, 0.2, 0.3, 0.4, 0.5], valid_until='2026-10-25T00:19:00Z')
        today = self.render('Heute', status, now=now)
        self.assertIn('| 25.10.2026 02:15 +0200 | 25.10.2026 02:30 +0200 | 0.100000 |', today)
        self.assertIn('| 25.10.2026 02:45 +0200 | 25.10.2026 02:00 +0100 | 0.300000 |', today)
        self.assertIn('| 25.10.2026 02:15 +0100 | 25.10.2026 02:30 +0100 | 0.500000 |', today)

    def test_render_time_excludes_started_slots_and_recomputes_the_local_date(self):
        today = self.render('Heute', fixture(), now=NOW + timedelta(seconds=10))
        self.assertNotIn('-0.070000', today)
        self.assertIn('08.11.2026 00:15 +0100', today)

    def test_absent_horizon_from_an_older_producer(self):
        status = fixture()
        del status['price_horizon']
        for title in ('Heute', 'Morgen'):
            self.assertEqual(self.render(title, status), UNAVAILABLE)

    def test_mismatched_heartbeat_stale_data_and_expiry(self):
        status = fixture()
        self.assertEqual(self.render('Morgen', status, state='unavailable'), UNAVAILABLE)
        self.assertEqual(self.render('Morgen', status, now=NOW - timedelta(seconds=1)), UNAVAILABLE)
        self.assertEqual(self.render('Morgen', status, now=NOW + timedelta(seconds=31)), UNAVAILABLE)
        status['price_horizon']['valid_until'] = '2026-11-07T22:59:58Z'
        self.assertEqual(self.render('Morgen', status, now=NOW + timedelta(seconds=8)), UNAVAILABLE)
        status['price_horizon']['valid_until'] = '2026-11-07T23:00:00Z'
        status['price_age_s'] = 598
        self.assertEqual(self.render('Morgen', status, now=NOW + timedelta(seconds=3)), UNAVAILABLE)

    def test_malformed_status_and_schedule_are_never_partially_rendered(self):
        for key, value in [('schema_version', True), ('schema_version', 2),
                           ('observed_at', '2026-11-07T22:59:50'), ('price_age_s', '2'),
                           ('price_age_s', -1), ('price_age_s', float('inf')), ('price_horizon', [])]:
            with self.subTest(key=key, value=value):
                self.assertEqual(self.render('Morgen', dict(fixture(), **{key: value})), UNAVAILABLE)
        for key, value in [('start', '2026-11-07T23:00:00'), ('start', NOW.isoformat()),
                           ('start', '2026-11-07T23:14:51Z'), ('valid_until', '2026-11-07T23:05:00'),
                           ('valid_until', '2026-11-07T23:09:51Z'), ('interval_minutes', '15'),
                           ('interval_minutes', 30), ('prices', '0.1'), ('prices', {'slot': 0.1}),
                           ('prices', [0.1, '0.2']), ('prices', [0.1, float('nan')]),
                           ('prices', [0.1, True]), ('prices', [0.1, None]), ('prices', [0.1] * 197)]:
            with self.subTest(key=key, value=repr(value)[:80]):
                status = fixture()
                status['price_horizon'][key] = value
                self.assertEqual(self.render('Morgen', status), UNAVAILABLE)
        status = fixture()
        status['price_horizon'].update(interval_minutes=60, prices=[0.1] * 50)
        self.assertEqual(self.render('Morgen', status), UNAVAILABLE)
