"""Replay the HA service's MQTT messages against the production preview modules."""

import asyncio
from functools import partial
import json
from pathlib import Path
import shutil
import subprocess
import unittest

from test_tesla_preview_refresh import NOW_MS, TeslaPreviewRefreshHarness


ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / ".superpowers/runtime/node-v22.14.0-linux-x64/bin/node"
NODE = str(RUNTIME) if RUNTIME.is_file() else shutil.which("node")

SCRIPT = """
import { readFileSync } from 'node:fs';
import { advanceTeslaPreviewReplan } from './src/ess-shadow/tesla-preview-replan.mjs';
import { buildStatusPayload } from './src/ess-shadow/mqtt-payload.mjs';

const { messages: [request, response], requestedMs, nowMs } = JSON.parse(readFileSync(0, 'utf8'));
const pending = advanceTeslaPreviewReplan(null, request, requestedMs,
  { value: 1, observedAtMs: requestedMs });
const ready = advanceTeslaPreviewReplan(pending, response, nowMs,
  { value: 1, observedAtMs: nowMs });
const hour = 3_600_000;
const intervals = [0.25, 0.20].map((totalEurPerKwh, index) => ({
  startMs: requestedMs + index * hour,
  endMs: requestedMs + (index + 1) * hour,
  totalEurPerKwh,
}));
const status = buildStatusPayload({
  nowMs,
  plan: { status: 'PLAN_INVALID', reason: 'SESSION_RESTART_UNCERTAIN' },
  telemetry: { ok: true, observedAtMs: nowMs, system: { soc: 26, minSoc: 24 },
    evcs: { state: 'CONNECTED', connected: true, mode: 'MANUAL', maxCurrentA: 16,
      powerKw: 0, currentA: 0, sessionEnergyKwh: 0 } },
  tariff: { currentOk: true, ok: false, code: 'PRICE_HORIZON_INCOMPLETE',
    fetchedAtMs: requestedMs, currentPrice: 0.25, intervalMinutes: 60,
    coverageEndMs: requestedMs + 2 * hour, intervals },
  maxPriceAgeSeconds: 600,
  evMaxPriceEurPerKwh: 0.3,
  tesla: {
    plug: { pluggedAtMs: requestedMs - hour },
    replan: ready,
    settings: { evFallbackEnabled: true, evFallbackHours: 2, evFallbackTargetSoc: 80,
      evFallbackUsableCapacityKwh: 60 },
    config: { evMaxPriceEurPerKwh: 0.3, evPhases: 3, evPhaseIndexes: [0, 1, 2],
      gridConnectionLimitKw: 12, gridReserveKw: 0,
      gridPhaseLimitA: [24, 24, 24], gridPhaseReserveA: [0, 0, 0] },
  },
});
console.log(JSON.stringify({ pending: pending?.phase, response: ready?.phase, status }));
"""


@unittest.skipUnless(NODE, "Node.js is required for the cross-language contract")
class TeslaPreviewRefreshPipelineTests(TeslaPreviewRefreshHarness, unittest.IsolatedAsyncioTestCase):
    async def test_original_soc_from_ha_builds_preview_with_blocked_legacy_plan(self):
        self.coordinator.on_refresh = partial(self.coordinator.fresh, offset_ms=40)
        await self.run_service()
        result = await asyncio.to_thread(
            subprocess.run, [NODE, "--input-type=module", "-e", SCRIPT], cwd=ROOT,
            input=json.dumps({
                "messages": self.services.wire_messages,
                "requestedMs": NOW_MS,
                "nowMs": self.clock.milliseconds(),
            }),
            text=True, capture_output=True, timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        received = json.loads(result.stdout)
        self.assertEqual((received["pending"], received["response"]), ("PENDING", "READY"))
        status = received["status"]
        self.assertEqual(status["plan_status"], "PLAN_INVALID")
        self.assertEqual(status["reason"], "SESSION_RESTART_UNCERTAIN")
        preview = status["ev_fallback_preview"]
        self.assertEqual(preview["state"], "BELOW_CAP")
        self.assertEqual(preview["window_source"], "MANUAL")
        self.assertEqual(preview["window_started_at"], "2026-11-14T13:00:00.123Z")
        self.assertEqual(preview["plugged_at"], "2026-11-14T12:00:00.123Z")
        self.assertEqual(preview["vehicle_soc"], 77)
        self.assertEqual(preview["soc_observed_at"], "2026-11-14T13:00:00.164Z")
        self.assertEqual(preview["required_kwh"], 2)
        self.assertEqual(preview["planned_kwh"], 2)
        self.assertEqual(len(preview["cycles"]), 1)
        self.assertEqual(preview["cycles"][0]["start"], "2026-11-14T14:00:00.123Z")
