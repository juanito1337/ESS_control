"""Preservation and status semantics of the saved dashboards; no live HA claim."""

from collections import Counter
from datetime import timedelta
import json
from pathlib import Path
import re
import unittest

from ha_template_env import render_template


HA = Path(__file__).resolve().parents[1]
BASELINE = json.loads((HA / 'tests/fixtures/dashboard-export-baseline.json').read_text())
ENTITY = re.compile(
    r'\b(?:sensor|binary_sensor|number|switch|select|light|climate|input_boolean|'
    r'input_number|input_select|input_text|script|automation|button|text|camera|fan|'
    r'cover|person|weather|update|device_tracker|humidifier|lock|media_player)\.[a-z0-9_]+(?![a-z0-9_*])'
)
ACTION_KEYS = ('tap_action', 'hold_action', 'double_tap_action',
               'icon_tap_action', 'icon_hold_action', 'icon_double_tap_action')


def nodes(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from nodes(child)
    elif isinstance(value, list):
        for child in value:
            yield from nodes(child)


def entities(value):
    return set(ENTITY.findall(json.dumps(value, ensure_ascii=False)))


def fingerprint(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False)


class SavedDashboardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboards = {
            name: json.loads((HA / 'dashboards' / f'{name}.json').read_text())
            for name in BASELINE['dashboards']
        }

    def test_existing_entities_and_view_paths_are_preserved(self):
        for name, old in BASELINE['dashboards'].items():
            with self.subTest(dashboard=name):
                current = self.dashboards[name]
                self.assertEqual(entities(current), set(old['entities']))
                paths = [v.get('path', str(i)) for i, v in enumerate(current['views'])]
                self.assertEqual(len(paths), len(set(paths)), 'Duplicate view path')
                self.assertTrue(set(old['paths']).issubset(paths))

    def test_mqtt_inventory_keeps_all_367_entities_on_their_device_pages(self):
        old = BASELINE['dashboards']['dashboard-mqtt-geraete']
        current = self.dashboards['dashboard-mqtt-geraete']
        self.assertEqual(len(entities(current)), 367)
        by_path = {v['path']: v for v in current['views']}
        for path, refs in old['entities_by_path'].items():
            if path != 'uebersicht':
                with self.subTest(path=path):
                    self.assertEqual(entities(by_path[path]), set(refs))

    def test_mqtt_inventory_does_not_add_device_controls(self):
        for node in nodes(self.dashboards['dashboard-mqtt-geraete']):
            self.assertNotIn('features', node)
            self.assertNotIn(node.get('type'), ('entities', 'thermostat', 'light'))
            for key in ACTION_KEYS:
                if key in node:
                    self.assertIn(node[key].get('action'), ('none', 'navigate'))
            if node.get('type') == 'tile':
                for key in ACTION_KEYS:
                    self.assertEqual(node.get(key), {'action': 'none'})

    def test_inventory_counts_distinguish_zero_off_unknown_unavailable_and_missing(self):
        summary = next(n for n in nodes(self.dashboards['dashboard-mqtt-geraete'])
                       if n.get('type') == 'markdown' and len(n.get('entity_id', [])) == 367)
        values = {'sensor.system_uptime_sec': '0', 'binary_sensor.system_status': 'off',
                  'sensor.system_bus_status': 'unavailable', 'binary_sensor.system_ntp_status': 'unknown'}
        rendered = render_template(summary['content'], states=values, attributes={})
        self.assertIn('**2 mit Zustand**', rendered)
        self.assertIn('**1 nicht verfügbar**', rendered)
        self.assertIn('**1 unbekannt**', rendered)
        self.assertIn('**363 fehlend**', rendered)

    def test_detail_table_preserves_zero_units_and_escapes_display_names(self):
        table = next(n for n in nodes(self.dashboards['dashboard-mqtt-geraete'])
                     if n.get('type') == 'markdown' and '| Wert |' in n.get('content', '')
                     and 'sensor.system_uptime_sec' in n.get('entity_id', []))
        attrs = {'sensor.system_uptime_sec': {'friendly_name': '<test>|Sekunden',
                                             'unit_of_measurement': 's'}}
        rendered = render_template(table['content'], states={'sensor.system_uptime_sec': '0'}, attributes=attrs)
        self.assertIn('0 s', rendered)
        self.assertNotIn('<test>', rendered)
        self.assertIn('&#124;', rendered)
        for value, label in [('unknown', 'Unbekannt'), ('unavailable', 'Nicht verfügbar')]:
            rendered = render_template(table['content'], states={'sensor.system_uptime_sec': value}, attributes=attrs)
            self.assertIn(label, rendered)
            self.assertNotIn(label + ' s', rendered)

    def test_exported_vehicle_summary_keeps_the_existing_freshness_guard(self):
        from test_dashboard import fixture, NOW, STATUS
        card = next(n for n in nodes(self.dashboards['ess-shadow'])
                    if n.get('type') == 'markdown' and "snapshot('at_glance_ev')" in n.get('content', ''))
        attributes, values = fixture()
        fresh = render_template(card['content'], states=values, attributes=attributes, now=NOW)
        self.assertIn('6.90 kW', fresh)
        attributes[STATUS]['observed_at'] = (NOW - timedelta(seconds=31)).isoformat()
        stale = render_template(card['content'], states=values, attributes=attributes, now=NOW)
        self.assertNotIn('6.90 kW', stale)

    def test_status_tables_keep_two_columns_for_unusual_device_names(self):
        for name in ('dashboard-heizung', 'dashboard-ausenlicht'):
            for card in nodes(self.dashboards[name]):
                content = card.get('content', '')
                if card.get('type') != 'markdown' or 'friendly_name' not in content:
                    continue
                refs = entities(card)
                values = {entity: '0' for entity in refs}
                attrs = {entity: {'friendly_name': 'Bridge | Test\n<info>',
                                  'unit_of_measurement': 'kW'} for entity in refs}
                rendered = render_template(content, states=values, attributes=attrs)
                with self.subTest(dashboard=name, title=card.get('title')):
                    self.assertNotIn('<info>', rendered)
                    self.assertIn('0 kW', rendered)
                    rows = [line for line in rendered.splitlines() if line.startswith('|')]
                    self.assertTrue(rows)
                    self.assertTrue(all(row.count('|') == 3 for row in rows), rows)

    def test_existing_explicit_device_actions_are_preserved_without_expansion(self):
        for name, old in BASELINE['dashboards'].items():
            current = []
            for node in nodes(self.dashboards[name]):
                for key, value in node.items():
                    if key.endswith('_action') and isinstance(value, dict):
                        if value.get('action') not in ('none', 'more-info', 'navigate', 'url'):
                            current.append({'key': key, 'value': value})
            with self.subTest(dashboard=name):
                self.assertEqual(Counter(map(fingerprint, current)),
                                 Counter(map(fingerprint, old['actions'])))

    def test_both_48_hour_heating_timelines_keep_the_original_binary_sources(self):
        expected = {'binary_sensor.boiler_hpcompon', 'binary_sensor.boiler_heating_active'}
        graphs = [n for n in nodes(self.dashboards['dashboard-heizung'])
                  if n.get('type') == 'history-graph' and expected <= entities(n)]
        self.assertEqual(len(graphs), 2)
        for graph in graphs:
            self.assertEqual(graph['hours_to_show'], 48)
            self.assertEqual(entities(graph), expected)

    def test_internal_navigation_targets_existing_dashboards_and_views(self):
        for name, dashboard in self.dashboards.items():
            for node in nodes(dashboard):
                for key in ACTION_KEYS:
                    action = node.get(key, {})
                    if action.get('action') != 'navigate':
                        continue
                    path = action['navigation_path'].strip('/').split('/')
                    with self.subTest(source=name, destination=path):
                        self.assertIn(path[0], self.dashboards)
                        views = self.dashboards[path[0]]['views']
                        valid = {v.get('path', str(i)) for i, v in enumerate(views)}
                        valid.update(str(i) for i in range(len(views)))
                        if len(path) > 1:
                            self.assertIn(path[1], valid)

    def test_simple_dynamic_markdown_renders_with_missing_unknown_and_unavailable_states(self):
        for name, dashboard in self.dashboards.items():
            refs = entities(dashboard)
            cases = ({}, {e: 'unknown' for e in refs}, {e: 'unavailable' for e in refs})
            for node in nodes(dashboard):
                content = node.get('content', '')
                if node.get('type') != 'markdown' or '{' not in content:
                    continue
                # Imported production macros have their own comprehensive existing tests.
                if '.jinja' in content:
                    continue
                for state_values in cases:
                    with self.subTest(dashboard=name, title=node.get('title'), case=next(iter(state_values.values()), 'missing')):
                        rendered = render_template(content, states=state_values, attributes={})
                        self.assertIsInstance(rendered, str)
                        self.assertNotIn('None', rendered)

    def test_missing_unknown_or_unavailable_plan_never_claims_no_block_reason(self):
        dashboard = self.dashboards['ess-shadow']
        card = next(n for n in nodes(dashboard) if n.get('title') == 'Planung und Steuerung')
        cases = ({}, {'sensor.ess_shadow_plan': 'unknown'},
                 {'sensor.ess_shadow_plan': 'unavailable'})
        for values in cases:
            with self.subTest(states=values):
                output = render_template(card['content'], states=values, attributes={})
                self.assertNotIn('Kein Sperrgrund gemeldet', output)
                self.assertNotIn('freigegeben', output.lower())
                self.assertTrue(any(label in output for label in ('Fehlend', 'Unbekannt', 'Nicht verfügbar')))


if __name__ == '__main__':
    unittest.main()
