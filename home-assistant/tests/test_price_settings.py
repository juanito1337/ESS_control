"""State-confirmed price-cap editors in the shipped native HA package."""
from pathlib import Path
import unittest

import yaml

from ha_template_env import render_template

ROOT = Path(__file__).resolve().parents[1]
TOPIC = 'ess_control/cerbo/settings'
FIELDS = {'ev_max_price': 'ev_max_price_ct_per_kwh',
          'house_max_price': 'house_battery_max_price_ct_per_kwh'}
FALLBACK_FIELDS = {'ev_fallback_hours': (1, 24, 'h'),
                   'ev_fallback_target_soc': (1, 100, '%'),
                   'ev_fallback_usable_capacity_kwh': (0, 200, 'kWh')}


class PriceSettingsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.package = yaml.safe_load((ROOT / 'ess-shadow-package.yaml').read_text())
        cls.numbers = cls.package['mqtt'].get('number', [])
        cls.by_id = {number['unique_id'].removeprefix('ess_shadow_'): number
                     for number in cls.numbers}

    def settings(self, **patch):
        return {'schema_version': 1, 'ready': True, 'ev_max_price_ct_per_kwh': 30,
                'house_battery_max_price_ct_per_kwh': 30, **patch}

    def render(self, number, payload, key='value_template'):
        template = number[key] if key == 'value_template' else number['availability'][1]['value_template']
        return render_template(template, value_json=payload).strip()

    def test_two_numeric_editors_publish_only_explicit_nonretained_price_caps(self):
        self.assertEqual(set(self.by_id), set(FIELDS) | set(FALLBACK_FIELDS))
        for name, field in FIELDS.items():
            number = self.by_id[name]
            self.assertEqual(number['default_entity_id'], 'number.ess_shadow_' + name)
            self.assertEqual(number['command_topic'], f'{TOPIC}/{field}/set')
            self.assertEqual(number['state_topic'], f'{TOPIC}/state')
            self.assertEqual(number['unit_of_measurement'], 'ct/kWh')
            self.assertEqual((number['mode'], number['min'], number['max'], number['step']),
                             ('box', -100, 200, 0.1))
            self.assertEqual(number['qos'], 1)
            self.assertIs(number['retain'], False)
            self.assertIs(number['optimistic'], False)
            self.assertNotIn('initial', number)
            self.assertEqual(number['payload_reset'], 'None')

    def test_only_acknowledged_numeric_settings_become_the_displayed_value(self):
        for name, field in FIELDS.items():
            number = self.by_id[name]
            self.assertEqual(self.render(number, self.settings()), '30')
            self.assertEqual(self.render(number, self.settings(**{field: -10.1})), '-10.1')
            self.assertEqual(self.render(number, self.settings(**{field: 34.567})), '34.567')
            for value in (None, True, '30', {}, [], float('inf'), float('nan'), -100.1, 200.1):
                with self.subTest(field=field, value=value):
                    self.assertEqual(self.render(number, self.settings(**{field: value})), 'None')
            for payload in (None, [], {}, self.settings(ready=False), self.settings(ready='true'),
                            self.settings(schema_version=True), self.settings(schema_version=2)):
                self.assertEqual(self.render(number, payload), 'None')

    def test_editing_is_independent_of_the_ev_plan_lock_and_source_measurements(self):
        for name in FIELDS:
            number = self.by_id[name]
            self.assertEqual(number['availability_mode'], 'all')
            self.assertEqual(number['availability'][0], {'topic': 'ess_control/cerbo/availability'})
            self.assertEqual(number['availability'][1]['topic'], f'{TOPIC}/state')
            self.assertEqual(self.render(number, self.settings(), 'availability'), 'online')
            self.assertEqual(self.render(number, self.settings(ev_max_price_ct_per_kwh=None), 'availability'), 'online')
            self.assertEqual(self.render(number, self.settings(ev_max_price_ct_per_kwh=34.567,
                                                              house_battery_max_price_ct_per_kwh=31.234),
                                         'availability'), 'online')
            for patch in ({'ready': False}, {'schema_version': True},
                          {'ev_max_price_ct_per_kwh': '30'}, {'house_battery_max_price_ct_per_kwh': 200.1}):
                self.assertEqual(self.render(number, self.settings(**patch), 'availability'), 'offline')

    def test_price_view_exposes_both_inputs_in_a_native_entities_card(self):
        dashboard = yaml.safe_load((ROOT / 'ess-shadow-dashboard.yaml').read_text())
        view = next(view for view in dashboard['views'] if view['path'] == 'ess-shadow-preise')
        cards = [card for section in view['sections'] for card in section['cards']]
        editor = next(card for card in cards if card.get('title') == 'Ladepreisgrenzen')
        self.assertEqual(editor['type'], 'entities')
        self.assertFalse(editor['show_header_toggle'])
        self.assertEqual({entity['entity'] for entity in editor['entities']},
                         {'number.ess_shadow_ev_max_price', 'number.ess_shadow_house_max_price'})

    def test_fallback_settings_wait_for_confirmation_on_exact_topics(self):
        fallback_switches = self.package['mqtt'].get('switch', [])
        self.assertEqual(len(fallback_switches), 1)
        fallback_switch = fallback_switches[0]
        self.assertEqual((fallback_switch['payload_on'], fallback_switch['payload_off']), ('true', 'false'))
        switch_field = 'ev_fallback_enabled'
        for field, entity in [(switch_field, fallback_switch), *[
                (field, self.by_id[field]) for field in FALLBACK_FIELDS]]:
            domain = 'switch' if field == switch_field else 'number'
            self.assertEqual(entity['default_entity_id'], f'{domain}.ess_shadow_{field}')
            self.assertEqual(entity['command_topic'], f'{TOPIC}/{field}/set')
            self.assertEqual(entity['state_topic'], f'{TOPIC}/state')
            self.assertEqual(entity['qos'], 1)
            self.assertFalse(entity['retain'])
            self.assertFalse(entity['optimistic'])
            self.assertEqual(entity['availability_mode'], 'all')
            self.assertEqual(entity['availability'][0], {'topic': 'ess_control/cerbo/availability'})
            self.assertEqual(entity['availability'][1]['topic'], f'{TOPIC}/state')
            self.assertEqual(self.render(entity, self.settings(), 'availability'), 'offline')
            if field == switch_field:
                cases = [(True, 'true'), (False, 'false')]
                invalid = [None, 'false', 0, 1]
            else:
                minimum, maximum, unit = FALLBACK_FIELDS[field]
                self.assertEqual((entity['min'], entity['max'], entity['step'], entity['unit_of_measurement']),
                                 (minimum, maximum, 1, unit))
                cases = [(minimum, str(minimum)), (maximum, str(maximum))]
                invalid = [None, True, str(minimum), minimum + 0.5, minimum - 1, maximum + 1]
            for value, expected in cases:
                payload = self.settings(**{field: value})
                self.assertEqual(self.render(entity, payload), expected)
                self.assertEqual(self.render(entity, payload, 'availability'), 'online')
                self.assertEqual(self.render(entity, dict(payload, ready=False)), 'None')
            for value in invalid:
                payload = self.settings(**{field: value})
                self.assertEqual(self.render(entity, payload), 'None')
                self.assertEqual(self.render(entity, payload, 'availability'), 'offline')
