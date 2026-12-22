"""Heating-only export regressions; no live Home Assistant acceptance claim."""

from collections import Counter
import json
from pathlib import Path
import re
import unittest

from ha_template_env import render_template


HA = Path(__file__).resolve().parents[1]
ENTITY = re.compile(r'\b(?:sensor|binary_sensor|number|select|switch|climate|input_number|'
                    r'input_select|input_boolean|button|script)\.[a-z0-9_]+(?![a-z0-9_*])')
ACTIONS = ('tap_action', 'hold_action', 'double_tap_action',
           'icon_tap_action', 'icon_hold_action', 'icon_double_tap_action')


def nodes(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from nodes(child)
    elif isinstance(value, list):
        for child in value:
            yield from nodes(child)


def key(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False)


class HeatingDashboardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboard = json.loads((HA / 'dashboards/dashboard-heizung.json').read_text())
        cls.baseline = json.loads((HA / 'tests/fixtures/heating-dashboard-baseline.json').read_text())

    def test_existing_heating_entities_and_paths_are_preserved(self):
        self.assertEqual(set(ENTITY.findall(key(self.dashboard))), set(self.baseline['entities']))
        paths = [view.get('path', str(i)) for i, view in enumerate(self.dashboard['views'])]
        self.assertTrue(set(self.baseline['paths']).issubset(paths))
        self.assertEqual(len(paths), len(set(paths)))

    def test_original_heating_history_and_statistics_are_unchanged(self):
        actual = [node for node in nodes(self.dashboard)
                  if node.get('type') in ('history-graph', 'statistics-graph')]
        self.assertEqual(Counter(map(key, actual)), Counter(map(key, self.baseline['graphs'])))

    def test_both_operating_timelines_keep_48_hours_and_their_sources(self):
        expected = {'binary_sensor.boiler_hpcompon', 'binary_sensor.boiler_heating_active'}
        graphs = [node for node in nodes(self.dashboard)
                  if node.get('type') == 'history-graph' and expected <= set(ENTITY.findall(key(node)))]
        self.assertEqual(len(graphs), 2)
        for graph in graphs:
            self.assertEqual(graph['hours_to_show'], 48)
            self.assertEqual(set(ENTITY.findall(key(graph))), expected)

    def test_existing_control_cards_remain_available(self):
        available = Counter(key(node) for node in nodes(self.dashboard))
        for card, count in Counter(map(key, self.baseline['controls'])).items():
            self.assertGreaterEqual(available[card], count)

    def test_new_measured_value_tiles_do_not_operate_devices(self):
        tiles = [node for node in nodes(self.dashboard) if node.get('type') == 'tile']
        self.assertTrue(tiles)
        for tile in tiles:
            self.assertNotIn('features', tile)
            for action in ACTIONS:
                self.assertEqual(tile.get(action), {'action': 'none'})

    def test_heating_status_templates_render_missing_and_unavailable_states(self):
        refs = set(self.baseline['entities'])
        cards = [node for node in nodes(self.dashboard)
                 if node.get('type') == 'markdown' and '{' in node.get('content', '')]
        self.assertTrue(cards)
        for state_values in ({}, {e: 'unknown' for e in refs}, {e: 'unavailable' for e in refs}):
            for card in cards:
                with self.subTest(title=card.get('title'), state=next(iter(state_values.values()), 'missing')):
                    output = render_template(card['content'], states=state_values, attributes={})
                    self.assertNotIn('None', output)

    def test_uvr_table_distinguishes_missing_unknown_unavailable_and_real_zero(self):
        card = next(node for node in nodes(self.dashboard)
                    if node.get('type') == 'markdown' and 'friendly_name' in node.get('content', ''))
        refs = set(ENTITY.findall(key(card)))
        self.assertEqual(len(refs), 10)
        entity = 'sensor.node_1_input_1'
        attrs = {entity: {'friendly_name': 'Temperatur | Test\n<Messung>', 'unit_of_measurement': '°C'}}
        for values, expected in [({}, 'Fehlend'), ({entity: 'unknown'}, 'Unbekannt'),
                                 ({entity: 'unavailable'}, 'Nicht verfügbar'), ({entity: '0'}, '0 °C')]:
            rendered = render_template(card['content'], states=values, attributes=attrs)
            self.assertIn(expected, rendered)
            self.assertNotIn('<Messung>', rendered)
            if expected != '0 °C':
                self.assertNotIn(expected + ' °C', rendered)
            self.assertTrue(all(line.count('|') == 3 for line in rendered.splitlines() if line.startswith('|')))


if __name__ == '__main__':
    unittest.main()
