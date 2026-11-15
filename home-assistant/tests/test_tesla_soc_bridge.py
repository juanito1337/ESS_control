"""Exercise the optional manual package's MQTT templates."""

from datetime import datetime, timezone
import json
from pathlib import Path
import unittest

from jinja2 import StrictUndefined
from jinja2.sandbox import ImmutableSandboxedEnvironment
import yaml

from ha_template_env import _number


PACKAGE = Path(__file__).resolve().parents[1] / 'tesla-soc-bridge.example.yaml'
MANUAL_ENTITY = 'input_number.ess_tesla_soc_manuell'
TOPIC = 'ess_control/cerbo/telemetry/tesla_soc'
NOW = datetime(2026, 11, 14, 13, 0, 0, 123456, tzinfo=timezone.utc)


def render(template, *, states=None, **context):
    states = states or {}
    env = ImmutableSandboxedEnvironment(undefined=StrictUndefined)
    env.globals.update(is_number=_number, utcnow=lambda: NOW,
                       states=lambda entity: states.get(entity, 'unknown'))
    env.filters['to_json'] = json.dumps
    return env.from_string(template).render(**context).strip()


class TeslaSocBridgeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.package = yaml.safe_load(PACKAGE.read_text())
        cls.manual = cls.package['script']['ess_tesla_soc_senden']

    def test_only_the_explicit_script_can_publish(self):
        self.assertEqual(set(self.package), {'input_number', 'script'})
        steps = self.manual['sequence']
        publish = [step for step in steps if step.get('action') == 'mqtt.publish']
        self.assertEqual(len(publish), 1)
        self.assertEqual(publish[0]['data']['topic'], TOPIC)
        self.assertEqual(publish[0]['data']['qos'], 1)
        self.assertIs(publish[0]['data']['retain'], False)
        actions = {step['action'] for step in steps if 'action' in step}
        self.assertEqual(actions, {'mqtt.publish', 'input_number.set_value'})

    def test_manual_submit_uses_current_time_and_consumes_the_input(self):
        helper = self.package['input_number']['ess_tesla_soc_manuell']
        self.assertEqual((helper['initial'], helper['min'], helper['max']), (-1, -1, 100))
        variables, condition, publish, reset = self.manual['sequence']
        for raw in ('73', '0', '100', '-1', 'unknown', 'nan', '101'):
            with self.subTest(raw=raw):
                soc = float(render(variables['variables']['soc'], states={MANUAL_ENTITY: raw}))
                self.assertEqual(render(condition['value_template'], soc=soc),
                                 'True' if raw in ('73', '0', '100') else 'False')
        payload = json.loads(render(publish['data']['payload'], soc=73))
        self.assertEqual(payload, {'schema_version': 1, 'soc': 73,
                                   'observed_at': '2026-11-14T13:00:00.123Z'})
        self.assertEqual(reset, {'action': 'input_number.set_value',
                                 'target': {'entity_id': MANUAL_ENTITY}, 'data': {'value': -1}})
