"""Behavior of shipped Markdown + native custom template; no installed HA claim."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import re
import unittest
from unittest.mock import patch

from jinja2.sandbox import ImmutableSandboxedEnvironment

import yaml

from ha_template_env import render_template

ROOT = Path(__file__).resolve().parents[1]
STATUS = 'sensor.ess_shadow_status'
PLAN = 'sensor.ess_shadow_plan'
PROCESS = 'sensor.ess_shadow_process'
NOW = datetime(2026, 11, 7, 12, 0, tzinfo=timezone.utc)


def iso(value):
    return value.isoformat()


def fixture(now=NOW):
    """Synthetic schema-1 messages, not observations of a running installation."""
    s = dict(schema_version=1, observed_at=iso(now - timedelta(seconds=2)),
             plan_status='PLAN_VALID', reason='CHEAPEST_BELOW_CAP',
             telemetry_availability='online', telemetry_age_s=1, price_age_s=10,
             ev_connected=True, ev_state='CHARGING', ev_mode='MANUAL',
             ev_power_kw=6.9, ev_session_energy_kwh=4.54, battery_soc=52,
             min_soc=20, current_price_eur_per_kwh=0.12, tariff_reason='OK')
    p = dict(schema_version=1, status='PLAN_VALID', reason='CHEAPEST_BELOW_CAP',
             created_at=iso(now - timedelta(seconds=5)),
             valid_until=iso(now + timedelta(seconds=20)), plan_id='fnv1a-12345678',
             deadline=iso(now + timedelta(hours=18)), window_id='2026-11-09@07:00[Europe/Berlin]',
             target_kwh=10, delivered_kwh=4.54, remaining_kwh=5.46,
             planned_kwh=5.46, missing_kwh=0, total_cost_eur=0.655,
             cycles=[dict(start=iso(now + timedelta(minutes=1)),
                          end=iso(now + timedelta(minutes=16)),
                          price_eur_per_kwh=0.12, current_a=10, power_kw=6.9,
                          energy_kwh=1.725, cost_eur=0.207)])
    return {STATUS: s, PLAN: p}, {STATUS: s['observed_at'], PLAN: p['status'], PROCESS: 'online'}


class DashboardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = ROOT / 'ess-shadow-dashboard.yaml'
        if not path.exists():
            raise AssertionError('Missing shipped dashboard: home-assistant/ess-shadow-dashboard.yaml')
        cls.dashboard = yaml.safe_load(path.read_text())
        cls.sections = cls.dashboard['views'][0]['sections']
        cls.cards = [c for section in cls.sections for c in section['cards']]
        cls.markdown = [c for c in cls.cards if c['type'] == 'markdown']

    def render(self, attrs=None, states=None, now=NOW):
        if attrs is None:
            attrs, states = fixture(now)
        return [render_template(c['content'], attributes=attrs, states=states, now=now)
                for c in self.markdown]

    def assert_blocked(self, attrs, states, now=NOW):
        output = self.render(attrs, states, now)[1]
        self.assertNotIn('| 07.', output)
        self.assertNotIn('| Start', output)
        self.assertNotIn('Geschätzte Plankosten:', output)
        self.assertNotIn('Geplante Energie:', output)
        return output

    def test_native_sections_and_only_known_display_or_settings_entities(self):
        view = self.dashboard['views'][0]
        self.assertEqual(view['type'], 'sections')
        self.assertEqual([s['cards'][0]['heading'] for s in self.sections],
                         ['Überblick', 'Ladeplanung', 'Verlauf', 'Diagnose'])
        package = yaml.safe_load((ROOT / 'ess-shadow-package.yaml').read_text())['mqtt']
        sensors = {s['default_entity_id'] for s in package['sensor']}
        known = sensors | {entity['default_entity_id'] for domain in ('number', 'switch')
                           for entity in package[domain]}
        known.update({'input_number.ess_tesla_soc_manuell', 'script.ess_tesla_soc_senden',
                      'script.ess_tesla_preview_neu_planen'})
        seen = set()
        def check(node):
            if isinstance(node, dict):
                if 'type' in node:
                    self.assertIn(node['type'], ['sections', 'grid', 'heading', 'markdown', 'history-graph', 'entities', 'button'])
                for key, value in node.items():
                    self.assertNotIn(key, ['service', 'automation', 'script', 'features'])
                    if key == 'perform_action':
                        self.assertEqual(value, 'script.ess_tesla_preview_neu_planen')
                    if key in ['entity', 'entity_id']:
                        for entity in value if isinstance(value, list) else [value]:
                            self.assertIn(entity, known)
                    if key in ('tap_action', 'hold_action', 'double_tap_action'):
                        self.assertIn(value['action'], ['none', 'more-info', 'perform-action'])
                    check(value)
            elif isinstance(node, list):
                for child in node:
                    check(child)
            elif isinstance(node, str):
                for entity in re.findall(r'sensor\.[a-z_]+', node):
                    self.assertIn(entity, known)
                    seen.add(entity)
        check(self.dashboard)
        macro = (ROOT / 'custom_templates/ess_shadow.jinja').read_text()
        seen.update(re.findall(r'sensor\.[a-z_]+', macro))
        self.assertEqual(seen, sensors)
        self.assertEqual(len(self.markdown), 3)
        for card in self.markdown:
            self.assertIn(STATUS, card['entity_id'])
            self.assertIn(PLAN, card['entity_id'])
            self.assertIn('snapshot', card['content'])
            self.assertIn('from_json', card['content'])

    def test_warm_cached_import_reads_changing_clock_and_messages(self):
        attrs, states = fixture()
        captured = {}
        def capture_environment(*args, **kwargs):
            captured['environment'] = ImmutableSandboxedEnvironment(*args, **kwargs)
            return captured['environment']
        # Build exactly the limited helper environment, then keep its native
        # Jinja loader/import cache warm across renders, as HA may do.
        with patch('ha_template_env.ImmutableSandboxedEnvironment', side_effect=capture_environment):
            render_template('', attributes=attrs, states=states, now=NOW)
        environment = captured['environment']
        clock = {'value': NOW}
        environment.globals['now'] = lambda: clock['value']
        overview = environment.from_string(self.markdown[0]['content'])
        planning = environment.from_string(self.markdown[1]['content'])
        self.assertIn('6.900 kW', overview.render())
        self.assertIn('| Start', planning.render())
        module = environment.get_template('ess_shadow.jinja')._get_default_module()
        clock['value'] = NOW + timedelta(seconds=31)
        self.assertNotIn('6.900 kW', overview.render())
        self.assertNotIn('| Start', planning.render())
        fresh_attrs, fresh_states = fixture(clock['value'])
        fresh_attrs[STATUS]['ev_power_kw'] = 2
        attrs.clear()
        attrs.update(fresh_attrs)
        states.clear()
        states.update(fresh_states)
        self.assertIn('2.000 kW', overview.render())
        self.assertIn('| Start', planning.render())
        self.assertIs(module, environment.get_template('ess_shadow.jinja')._get_default_module())

    def test_no_data_never_means_zero_or_disconnected(self):
        overview, planning, diagnostic = self.render({}, {})
        self.assertIn('unbekannt', overview)
        self.assertNotIn('nicht verbunden', overview)
        self.assertNotIn('0.000 kW', overview)
        self.assertNotIn('| Start', planning)
        self.assertIn('Status', diagnostic)

    def test_valid_plan_and_current_values(self):
        overview, planning, diagnostic = self.render()
        self.assertIn('passiv', overview)
        self.assertIn('extern', overview)
        self.assertIn('4.540 kWh', overview)
        self.assertIn('6.900 kW', overview)
        self.assertIn('Geplante Energie: 5.460 kWh', planning)
        self.assertIn('Geschätzte Plankosten: 0.655 EUR', planning)
        self.assertIn('| Start', planning)
        self.assertIn('07.11.2026 13:01 +0100', planning)
        self.assertIn('fnv1a-12345678', diagnostic)

    def test_old_restart_gate_and_charged_are_not_tesla_soc(self):
        attrs, states = fixture()
        s, p = attrs[STATUS], attrs[PLAN]
        s.pop('tariff_reason')
        s.update(ev_state='CHARGED', plan_status='PLAN_INVALID', reason='SESSION_RESTART_UNCERTAIN')
        p.update(status='PLAN_INVALID', reason='SESSION_RESTART_UNCERTAIN', total_cost_eur=0, cycles=[], valid_until=None)
        states[PLAN] = p['status']
        overview, planning, diagnostic = self.render(attrs, states)
        self.assertIn('CHARGED', overview)
        self.assertIn('nimmt keine Ladung an', overview)
        self.assertIn('kein Nachweis', overview)
        self.assertIn('SESSION_RESTART_UNCERTAIN', planning)
        self.assertIn('bestätigte Ladehistorie fehlt', planning)
        self.assertNotIn('Geschätzte Plankosten: 0', planning)
        self.assertIn('vom Flow noch nicht geliefert', diagnostic)
        self.assertNotIn('Zugang abgelehnt', diagnostic)

    def test_tariff_reason_is_independent_and_explicit(self):
        attrs, states = fixture()
        attrs[STATUS]['tariff_reason'] = 'PRICE_HORIZON_INCOMPLETE'
        output = self.render(attrs, states)[2]
        self.assertIn('Preishorizont unvollständig', output)
        self.assertIn('PRICE_HORIZON_INCOMPLETE', output)
        attrs[STATUS]['tariff_reason'] = 'PRICE_HTTP_UNAUTHORIZED'
        self.assertIn('Zugang abgelehnt', self.render(attrs, states)[2])
        attrs[STATUS]['tariff_reason'] = 'PRICE_GRAPHQL_UNAUTHORIZED'
        output = self.render(attrs, states)[2]
        self.assertIn('Zugang abgelehnt', output)
        self.assertIn('PRICE_GRAPHQL_UNAUTHORIZED', output)

    def test_main_plan_keeps_legacy_status_and_checks_published_status_identity(self):
        attrs, states = fixture()
        self.assertIn('| Start', self.render(attrs, states)[1])
        for status_id, plan_id in [('fnv1a-87654321', 'fnv1a-12345678'),
                                  ('fnv1a-12345678', None),
                                  ('fnv1a-12345678\n', 'fnv1a-12345678\n'),
                                  ([], []), ('malformed', 'malformed')]:
            with self.subTest(status_id=status_id, plan_id=plan_id):
                attrs[STATUS]['plan_id'] = status_id
                attrs[PLAN]['plan_id'] = plan_id
                self.assert_blocked(attrs, states)
        attrs[STATUS]['plan_id'] = attrs[PLAN]['plan_id'] = 'fnv1a-12345678'
        self.assertIn('| Start', self.render(attrs, states)[1])

    def test_main_plan_legacy_fallback_distinguishes_absent_and_null_ids(self):
        attrs, states = fixture()
        del attrs[PLAN]['plan_id']
        self.assertIn('| Start', self.render(attrs, states)[1])
        for entity, plan_id in [(STATUS, None), (PLAN, None), (PLAN, 'malformed')]:
            with self.subTest(entity=entity, plan_id=plan_id):
                attrs, states = fixture()
                attrs[entity]['plan_id'] = plan_id
                self.assert_blocked(attrs, states)

    def test_telemetry_outage_keeps_price_but_hides_actuals_and_plan(self):
        attrs, states = fixture()
        attrs[STATUS]['telemetry_availability'] = 'offline'
        overview, _, diagnostic = self.render(attrs, states)
        self.assertNotIn('4.540', overview)
        self.assertNotIn('6.900', overview)
        self.assertIn('0.120000 EUR/kWh', overview)
        self.assertIn('Telemetrie', diagnostic)
        self.assert_blocked(attrs, states)

    def test_effective_age_adds_elapsed_time_and_rejects_invalid_ages(self):
        for field, bad in [('telemetry_age_s', 29), ('price_age_s', 599),
                           ('telemetry_age_s', -1), ('price_age_s', -1),
                           ('telemetry_age_s', float('nan')), ('price_age_s', '10'),
                           ('telemetry_age_s', True), ('price_age_s', None)]:
            with self.subTest(field=field, bad=bad):
                attrs, states = fixture()
                attrs[STATUS][field] = bad
                overview = self.render(attrs, states)[0]
                if field.startswith('telemetry'):
                    self.assertNotIn('6.900', overview)
                else:
                    self.assertNotIn('0.120000 EUR/kWh', overview)
                self.assert_blocked(attrs, states)
        attrs, states = fixture()
        attrs[STATUS]['telemetry_age_s'] = 28
        self.assertIn('6.900', self.render(attrs, states)[0])
        self.assertIn('30.0 s', self.render(attrs, states)[2])

    def test_stale_retained_attributes_and_unavailable_bridge_states(self):
        for entity, state in [(STATUS, 'unavailable'), (PLAN, 'unavailable'),
                              (STATUS, 'unknown'), (PLAN, 'unknown')]:
            attrs, states = fixture()
            states[entity] = state
            self.assert_blocked(attrs, states)
            if entity == STATUS:
                self.assertNotIn('6.900', self.render(attrs, states)[0])
        attrs, states = fixture()
        self.assert_blocked(attrs, states, NOW + timedelta(seconds=31))
        self.assertNotIn('6.900', self.render(attrs, states, NOW + timedelta(seconds=31))[0])

    def test_invalid_timestamps_schemas_and_state_alignment(self):
        for entity, key, value in [(STATUS, 'observed_at', 'broken'),
                                  (STATUS, 'observed_at', '2026-11-07T12:00:00'),
                                  (STATUS, 'observed_at', iso(NOW + timedelta(seconds=1))),
                                  (STATUS, 'observed_at', iso(NOW - timedelta(seconds=31))),
                                  (PLAN, 'created_at', 'broken'),
                                  (PLAN, 'created_at', iso(NOW + timedelta(seconds=1))),
                                  (PLAN, 'created_at', iso(NOW - timedelta(seconds=181))),
                                  (PLAN, 'valid_until', 'broken'),
                                  (PLAN, 'valid_until', iso(NOW)),
                                  (STATUS, 'schema_version', 2), (PLAN, 'schema_version', True),
                                  (STATUS, 'reason', 'NO_CHEAP_SLOTS'),
                                  (STATUS, 'plan_status', 'PLAN_INVALID'),
                                  (PLAN, 'status', 'PLAN_INVALID')]:
            with self.subTest(entity=entity, key=key, value=value):
                attrs, states = fixture()
                attrs[entity][key] = value
                self.assert_blocked(attrs, states)
        attrs, states = fixture()
        states[STATUS] = iso(NOW)
        self.assert_blocked(attrs, states)

    def test_cross_topic_waits_for_newer_matching_status(self):
        attrs, states = fixture()
        attrs[PLAN]['created_at'] = iso(NOW - timedelta(seconds=1))
        self.assertIn('Warte auf passende Statusmeldung', self.assert_blocked(attrs, states))
        attrs[STATUS]['observed_at'] = iso(NOW)
        states[STATUS] = iso(NOW)
        self.assertIn('| Start', self.render(attrs, states)[1])
        attrs[STATUS]['reason'] = 'EV_ABSENT'
        self.assertIn('Warte auf passende Statusmeldung', self.assert_blocked(attrs, states))

    def test_partial_empty_and_infeasible_plans(self):
        attrs, states = fixture()
        attrs[STATUS].update(plan_status='PLAN_PARTIAL', reason='INSUFFICIENT_CHEAP_ENERGY')
        attrs[PLAN].update(status='PLAN_PARTIAL', reason='INSUFFICIENT_CHEAP_ENERGY', missing_kwh=2)
        states[PLAN] = 'PLAN_PARTIAL'
        self.assertIn('Teilplan', self.render(attrs, states)[1])
        self.assertIn('Fehlmenge: 2.000 kWh', self.render(attrs, states)[1])
        attrs[PLAN]['missing_kwh'] = 0
        self.assertIn('Fehlmenge: <0.001 kWh', self.render(attrs, states)[1])
        for reason, expected in [('EV_ABSENT', 'Fahrzeug abwesend'),
                                 ('EV_TARGET_SATISFIED', 'Periodenziel erreicht')]:
            attrs, states = fixture()
            attrs[STATUS]['reason'] = reason
            attrs[PLAN].update(reason=reason, cycles=[], planned_kwh=0, total_cost_eur=0)
            self.assertIn(expected, self.render(attrs, states)[1])
            self.assertNotIn('| Start', self.render(attrs, states)[1])
        attrs, states = fixture()
        attrs[STATUS].update(plan_status='PLAN_INFEASIBLE', reason='EV_NOT_ACCEPTING_CHARGE')
        attrs[PLAN].update(status='PLAN_INFEASIBLE', reason='EV_NOT_ACCEPTING_CHARGE', cycles=[])
        states[PLAN] = 'PLAN_INFEASIBLE'
        self.assertIn('nicht ausführbar', self.assert_blocked(attrs, states))
        attrs, states = fixture()
        attrs[PLAN]['cycles'] = []
        self.assertIn('Leerer Plan ohne passende Begründung', self.assert_blocked(attrs, states))

    def test_malformed_partial_or_cycle_never_yields_false_quantities(self):
        for field, value in [('planned_kwh', None), ('total_cost_eur', float('inf')),
                             ('cycles', None), ('target_kwh', True)]:
            attrs, states = fixture()
            attrs[PLAN][field] = value
            self.assert_blocked(attrs, states)
        attrs, states = fixture()
        attrs[PLAN]['cycles'][0]['price_eur_per_kwh'] = None
        self.assert_blocked(attrs, states)
        attrs, states = fixture()
        attrs[PLAN]['cycles'][0]['start'] = 'bad'
        self.assert_blocked(attrs, states)

    def test_malformed_code_types_are_unknown_without_render_errors(self):
        for entity, field, value in [(PLAN, 'status', []), (PLAN, 'reason', {}),
                                     (STATUS, 'reason', []), (STATUS, 'plan_status', {}),
                                     (STATUS, 'tariff_reason', []), (STATUS, 'ev_state', [])]:
            with self.subTest(entity=entity, field=field):
                attrs, states = fixture()
                attrs[entity][field] = value
                output = self.render(attrs, states)
                self.assertEqual(len(output), 3)
                if field not in ['tariff_reason', 'ev_state']:
                    self.assert_blocked(attrs, states)

    def test_zero_negative_prices_and_costs_survive(self):
        for price in [0, -0.05]:
            attrs, states = fixture()
            attrs[STATUS]['current_price_eur_per_kwh'] = price
            attrs[STATUS]['ev_power_kw'] = 0
            attrs[PLAN]['total_cost_eur'] = price
            attrs[PLAN]['cycles'][0].update(price_eur_per_kwh=price, cost_eur=price)
            overview, planning, _ = self.render(attrs, states)
            self.assertIn(f'{price:.6f} EUR/kWh', overview)
            self.assertIn('0.000 kW', overview)
            self.assertIn(f'Geschätzte Plankosten: {price:.3f} EUR', planning)
            self.assertIn(f'| {price:.6f} |', planning)
        attrs, states = fixture()
        attrs[STATUS]['ev_connected'] = None
        self.assertIn('Verbindung: unbekannt', self.render(attrs, states)[0])
        self.assertNotIn('nicht verbunden', self.render(attrs, states)[0])

    def test_all_144_cycles_and_finished_intervals(self):
        attrs, states = fixture()
        cycle = attrs[PLAN]['cycles'][0]
        attrs[PLAN]['cycles'] = [dict(cycle, start=iso(NOW + timedelta(minutes=15*i)),
                                    end=iso(NOW + timedelta(minutes=15*(i+1)))) for i in range(144)]
        output = self.render(attrs, states)[1]
        self.assertEqual(len([line for line in output.splitlines() if re.match(r'\| \d\d\.', line)]), 144)
        attrs[PLAN]['cycles'].insert(0, dict(cycle, start=iso(NOW-timedelta(minutes=15)), end=iso(NOW)))
        # Finished intervals are not silently presented as future.
        output = self.render(attrs, states)[1]
        self.assertIn('bereits beendet', output)
        self.assertEqual(len([line for line in output.splitlines() if re.match(r'\| \d\d\.', line)]), 144)

    def test_berlin_dates_dst_offsets_and_actual_history_units(self):
        dst_now = datetime(2026, 10, 25, 0, 0, tzinfo=timezone.utc)
        attrs, states = fixture(dst_now)
        cycle = attrs[PLAN]['cycles'][0]
        attrs[PLAN]['cycles'] = [dict(cycle, start='2026-10-25T00:15:00+00:00', end='2026-10-25T00:30:00+00:00'),
                                  dict(cycle, start='2026-10-25T01:15:00+00:00', end='2026-10-25T01:30:00+00:00')]
        output = self.render(attrs, states, dst_now)[1]
        self.assertIn('25.10.2026 02:15 +0200', output)
        self.assertIn('25.10.2026 02:15 +0100', output)
        graphs = [c for c in self.cards if c['type'] == 'history-graph']
        self.assertEqual(len(graphs), 4)
        self.assertTrue(all(c['hours_to_show'] == 24 for c in graphs))
        package = yaml.safe_load((ROOT/'ess-shadow-package.yaml').read_text())
        units = {s['default_entity_id']: s.get('unit_of_measurement') for s in package['mqtt']['sensor']}
        seen = set()
        for graph in graphs:
            ids = [e['entity'] if isinstance(e, dict) else e for e in graph['entities']]
            self.assertEqual(len({units[e] for e in ids}), 1)
            seen.update(ids)
        self.assertEqual(len(seen), 5)


if __name__ == '__main__':
    unittest.main()
