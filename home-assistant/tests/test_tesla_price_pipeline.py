"""Cross-language contract: real Shadow payload -> shipped HA templates.

This uses no MQTT connection or HA service. The HA state/time API model is the
same limited deterministic model as the other template tests; native HA loading
and real notification delivery remain distinct deployment checks.
"""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import shutil
import subprocess
import unittest

import yaml

from ha_template_env import render_template


ROOT = Path(__file__).resolve().parents[2]
HA = ROOT / "home-assistant"
NOW = datetime(2026, 11, 29, 16, 0, tzinfo=timezone.utc)
NODE = shutil.which("node")
if NODE is None:
    runtime = ROOT / ".superpowers/runtime/node-v22.14.0-linux-x64/bin/node"
    NODE = str(runtime) if runtime.is_file() else None

SCRIPT = """
import { buildStatusPayload } from './src/ess-shadow/mqtt-payload.mjs';
const nowMs = Date.parse('2026-11-29T16:00:00.000Z');
const prices = [0.5,0.5,0.5,0.5,0.2,-0.1,0.25,0.5];
const tariff = {currentOk:true,ok:false,code:'PRICE_HORIZON_INCOMPLETE',
  fetchedAtMs:nowMs-1000,currentPrice:prices[0],intervalMinutes:15,
  coverageEndMs:nowMs+prices.length*900000,
  intervals:prices.map((price,i)=>({startMs:nowMs+i*900000,
    endMs:nowMs+(i+1)*900000,totalEurPerKwh:price}))};
const telemetry = {ok:true,observedAtMs:nowMs,system:{soc:26,minSoc:24},
  evcs:{state:'DISCONNECTED',connected:false,mode:'MANUAL',
    powerKw:0,currentA:0,sessionEnergyKwh:0}};
const common = {nowMs,tariff,maxPriceAgeSeconds:600,evMaxPriceEurPerKwh:0.3,
  plan:{status:'PLAN_INVALID',reason:'SESSION_RESTART_UNCERTAIN'}};
console.log(JSON.stringify([
  buildStatusPayload({...common,telemetry}),
  buildStatusPayload({...common,telemetry:null}),
  buildStatusPayload({...common,telemetry:{...telemetry,evcs:{...telemetry.evcs,
    connected:true,state:'CONNECTED'}}}),
]));
"""


@unittest.skipUnless(NODE, "Node.js is required for the cross-language contract")
class TeslaPricePipelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        result = subprocess.run(
            [NODE, "--input-type=module", "-e", SCRIPT], cwd=ROOT,
            text=True, capture_output=True, check=True, timeout=15,
        )
        cls.payloads = json.loads(result.stdout)
        cls.package = yaml.safe_load((HA / "tesla-price-reminder-package.yaml").read_text())
        cls.card = yaml.safe_load((HA / "tesla-price-reminder-cards.yaml").read_text())["cards"][0]

    def receive(self, payload, now=NOW):
        sensor = self.package["mqtt"]["sensor"][0]
        entity = sensor["default_entity_id"]
        state = render_template(sensor["value_template"], value_json=payload, now=now).strip()
        attrs = json.loads(render_template(sensor["json_attributes_template"], value_json=payload, now=now))
        states = {
            entity: state,
            "input_boolean.ess_tesla_price_reminder_enabled": "on",
            "input_number.ess_tesla_price_reminder_lead_minutes": "60",
            "input_text.ess_tesla_price_reminder_ha_history": "",
            "input_text.ess_tesla_price_reminder_phone_history": "",
        }
        kwargs = {"states": states, "attributes": {entity: attrs}, "now": now}
        candidate = json.loads(render_template(
            "{% from 'tesla_price_reminder.jinja' import candidate %}{{ candidate() }}", **kwargs))
        return attrs, candidate, render_template(self.card["content"], **kwargs)

    def test_real_unplugged_invalid_plan_payload_displays_and_reminds(self):
        payload = self.payloads[0]
        self.assertEqual(payload["availability"], "offline")
        attrs, candidate, card = self.receive(payload)
        self.assertEqual(attrs["source_state"], "READY")
        self.assertEqual(candidate["window"]["start"], "2026-11-29T17:00:00.000Z")
        self.assertEqual(candidate["window"]["end"], "2026-11-29T17:45:00.000Z")
        self.assertTrue(candidate["ha_history"])
        self.assertTrue(candidate["phone_history"])
        self.assertIn("18:00", card)
        self.assertIn("-0,1", card)

    def test_unknown_or_connected_telemetry_keeps_prices_without_reminding(self):
        for payload in self.payloads[1:]:
            with self.subTest(connected=payload["ev_connected"]):
                attrs, candidate, card = self.receive(payload)
                self.assertEqual(attrs["source_state"], "READY")
                self.assertIn("18:00", card)
                self.assertEqual(candidate, {})

    def test_real_source_expiry_hides_old_windows_without_a_new_payload(self):
        _, candidate, card = self.receive(self.payloads[0], NOW + timedelta(minutes=11))
        self.assertEqual(candidate, {})
        self.assertIn("veraltet", card)


if __name__ == "__main__":
    unittest.main()
