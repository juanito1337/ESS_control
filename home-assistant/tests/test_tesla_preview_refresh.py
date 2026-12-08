"""Exercise the explicit preview service against offline Fleet and MQTT boundaries."""

import asyncio
from datetime import timedelta
from functools import partial
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

COMPONENT = Path(__file__).resolve().parents[1] / 'custom_components' / 'ess_tesla_soc'
NOW_MS = 1794661200123
REQUEST_TOPIC = 'ess_control/cerbo/preview/tesla/replan'
RESPONSE_TOPIC = 'ess_control/cerbo/preview/tesla/soc/response'
DATA = {
    'state': 'online', 'charge_state_timestamp': NOW_MS - 9 * 60 * 60 * 1000,
    'charge_state_battery_level': 78, 'charge_state_usable_battery_level': 77,
    'charge_state_conn_charge_cable': 'IEC', 'charge_state_charging_state': 'Stopped',
}


class HAError(Exception):
    """Stand-in for errors crossing Home Assistant's external service boundary."""


class Clock:
    def __init__(self):
        self.elapsed = 0
        self.sleeps = []
        self.on_sleep = None

    def milliseconds(self):
        return NOW_MS + round(self.elapsed * 1000)

    async def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.elapsed += seconds
        if self.on_sleep:
            await self.on_sleep()


class Coordinator:
    def __init__(self, clock, events):
        self.data = dict(DATA)
        self.last_update_success = True
        self.last_exception = None
        self.update_interval = timedelta(seconds=600)
        self._rate_limit_logged = False
        self.clock = clock
        self.events = events
        self.updates = 0
        self.on_refresh = self.fresh

    async def fresh(self, *, offset_ms=0):
        self.clock.elapsed += .001
        self.data = {**self.data, 'state': 'online',
                     'charge_state_timestamp': self.clock.milliseconds() + offset_ms}

    async def async_refresh(self):
        self.updates += 1
        self.events.append(('refresh', self.clock.elapsed))
        await self.on_refresh()


class Services:
    def __init__(self, events, coordinator):
        self.events = events
        self.coordinator = coordinator
        self.registered = {}
        self.messages = []
        self.wire_messages = []
        self.available = {('mqtt', 'publish'), ('button', 'press')}
        self.fail_publish = None
        self.on_wake = None

    def has_service(self, domain, service):
        return (domain, service) in self.available

    def async_register(self, domain, service, handler, **kwargs):
        self.registered[domain, service] = handler

    async def async_call(self, domain, service, data, **kwargs):
        if (domain, service) == ('mqtt', 'publish'):
            self.events.append(('publish', data['topic']))
            if self.fail_publish and self.fail_publish(data):
                raise HAError('broker unavailable')
            self.wire_messages.append(data)
            self.messages.append({**data, 'payload': json.loads(data['payload'])})
            return
        if (domain, service) == ('button', 'press'):
            self.events.append(('wake', data['entity_id']))
            self.coordinator.data['state'] = 'online'
            if self.on_wake:
                await self.on_wake()
            return
        raise AssertionError(f'Unexpected external call: {domain}.{service}')


class TeslaPreviewRefreshHarness:
    async def asyncSetUp(self):
        self.clock = Clock()
        self.events = []
        self.coordinator = Coordinator(self.clock, self.events)
        self.vehicle = SimpleNamespace(vin='TESTVIN', coordinator=self.coordinator, signing=True)
        self.entry = SimpleNamespace(entry_id='selected',
                                     runtime_data=SimpleNamespace(vehicles=[self.vehicle]))
        self.sensor = SimpleNamespace(platform='tesla_fleet', domain='sensor', disabled_by=None,
                                      config_entry_id='selected', device_id='vehicle-device',
                                      unique_id='TESTVIN-charge_state_battery_level')
        self.wake = SimpleNamespace(platform='tesla_fleet', domain='button', disabled_by=None,
                                    config_entry_id='selected', device_id='vehicle-device',
                                    unique_id='TESTVIN-wake', entity_id='button.renamed_wake')
        self.registry = Mock()
        self.registry.async_get.side_effect = lambda entity: {
            'sensor.test_battery': self.sensor, 'button.renamed_wake': self.wake,
        }.get(entity)
        self.registry.async_get_entity_id.side_effect = lambda domain, platform, unique: (
            'button.renamed_wake' if (domain, platform, unique) == ('button', 'tesla_fleet', 'TESTVIN-wake')
            else None)
        self.loaded = {'mqtt': [object()], 'tesla_fleet': [self.entry]}
        self.services = Services(self.events, self.coordinator)
        self.hass = SimpleNamespace(services=self.services, data={}, config_entries=SimpleNamespace(
            async_loaded_entries=lambda domain: self.loaded[domain]))
        registry_module = SimpleNamespace(async_get=lambda hass: self.registry)
        fake_modules = {
            'homeassistant.core': SimpleNamespace(HomeAssistant=object),
            'homeassistant.exceptions': SimpleNamespace(HomeAssistantError=HAError),
            'homeassistant.helpers': SimpleNamespace(config_validation=Mock(), entity_registry=registry_module),
            'homeassistant.helpers.event': SimpleNamespace(async_track_time_interval=Mock()),
            'homeassistant.helpers.typing': SimpleNamespace(ConfigType=dict),
            'probatio': Mock(),
        }
        spec = spec_from_file_location(f'ess_tesla_refresh_{id(self)}', COMPONENT / '__init__.py')
        self.integration = module_from_spec(spec)
        self.modules_patch = patch.dict(sys.modules, {**fake_modules, spec.name: self.integration})
        self.modules_patch.start()
        self.addCleanup(self.modules_patch.stop)
        spec.loader.exec_module(self.integration)
        await self.integration.async_setup(self.hass, {
            'ess_tesla_soc': {'battery_level_entity': 'sensor.test_battery'},
        })

    async def run_service(self):
        self.assertIn(('ess_tesla_soc', 'refresh_preview'), self.services.registered,
                      'The component must register its explicit preview refresh service')
        helper = sys.modules[self.integration.__name__ + '.refresh']
        with patch.object(helper, '_utc_ms', self.clock.milliseconds), \
                patch.object(helper, 'monotonic', lambda: self.clock.elapsed), \
                patch.object(helper, 'sleep', self.clock.sleep):
            await self.services.registered['ess_tesla_soc', 'refresh_preview'](
                SimpleNamespace(data={}, context=None))


class TeslaPreviewRefreshTests(TeslaPreviewRefreshHarness, unittest.IsolatedAsyncioTestCase):
    def assert_error_response(self, reason):
        request, response = self.services.messages
        self.assertEqual(response['topic'], RESPONSE_TOPIC)
        self.assertEqual(response['payload'], {
            'schema_version': 1, 'request_id': request['payload']['request_id'],
            'status': 'error', 'reason': reason,
        })
        self.assertFalse(response['retain'])
        self.assertEqual(response['qos'], 1)

    async def test_request_precedes_fetch_and_unchanged_soc_with_new_tesla_time_succeeds(self):
        await self.run_service()
        request, response = self.services.messages
        self.assertEqual(request['topic'], REQUEST_TOPIC)
        self.assertEqual(request['payload']['requested_at'], '2026-11-14T13:00:00.123Z')
        self.assertRegex(request['payload']['request_id'], r'^[0-9a-f]{32}$')
        self.assertEqual(set(request['payload']), {'schema_version', 'request_id', 'requested_at'})
        self.assertEqual(request['payload']['schema_version'], 1)
        self.assertEqual(response['payload'], {
            'schema_version': 1, 'request_id': request['payload']['request_id'], 'status': 'ok',
            'soc': 77, 'observed_at': '2026-11-14T13:00:00.124Z', 'cable_connected': True,
        })
        self.assertEqual(response['topic'], RESPONSE_TOPIC)
        for message in self.services.messages:
            self.assertEqual((message['qos'], message['retain']), (1, False))
        self.assertEqual(self.events[0], ('publish', REQUEST_TOPIC))
        self.assertFalse(any(event[0] == 'wake' for event in self.events))

    async def test_rechecks_original_timestamp_before_another_forced_read(self):
        self.coordinator.on_refresh = partial(self.coordinator.fresh, offset_ms=40)
        try:
            await self.run_service()
        except HAError as err:
            reason = self.services.messages[-1]['payload'].get('reason')
            self.fail(f'{reason} after {self.coordinator.updates} reads and {self.clock.elapsed}s ({err})')
        request, response = self.services.messages
        self.assertEqual(response['payload'], {
            'schema_version': 1, 'request_id': request['payload']['request_id'], 'status': 'ok',
            'soc': 77, 'observed_at': '2026-11-14T13:00:00.164Z', 'cable_connected': True,
        })
        self.assertEqual(self.events, [('publish', REQUEST_TOPIC), ('refresh', 0),
                                      ('publish', RESPONSE_TOPIC)])
        self.assertAlmostEqual(self.clock.elapsed, 10.001)

    async def test_accepts_a_successful_coordinator_update_during_the_wait(self):
        async def stale():
            self.coordinator.data = dict(DATA)

        self.coordinator.on_refresh = stale
        self.clock.on_sleep = self.coordinator.fresh
        await self.run_service()
        self.assertEqual(self.services.messages[-1]['payload']['observed_at'],
                         '2026-11-14T13:00:10.124Z')
        self.assertEqual(self.events, [('publish', REQUEST_TOPIC), ('refresh', 0),
                                      ('publish', RESPONSE_TOPIC)])

    async def test_permanently_future_timestamp_times_out_without_restamping(self):
        self.coordinator.on_refresh = partial(self.coordinator.fresh, offset_ms=120_000)
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('FRESH_SOC_TIMEOUT')
        self.assertEqual(self.clock.elapsed, 115)
        self.assertFalse(any(event[0] == 'wake' for event in self.events))

    async def test_vehicle_replacement_while_waiting_invalidates_the_cached_report(self):
        async def reload_vehicle():
            self.entry.runtime_data.vehicles = [SimpleNamespace(vin='TESTVIN', coordinator=self.coordinator)]

        self.coordinator.on_refresh = partial(self.coordinator.fresh, offset_ms=40)
        self.clock.on_sleep = reload_vehicle
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('FLEET_UNAVAILABLE')
        self.assertEqual(self.coordinator.updates, 1)

    async def test_backoff_started_while_waiting_rejects_the_cached_report(self):
        async def rate_limit():
            self.coordinator._rate_limit_logged = True

        self.coordinator.on_refresh = partial(self.coordinator.fresh, offset_ms=40)
        self.clock.on_sleep = rate_limit
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('FLEET_RATE_LIMITED')
        self.assertEqual(self.coordinator.updates, 1)

    async def test_cached_disconnect_is_reported_as_soon_as_its_timestamp_is_valid(self):
        async def disconnected():
            await self.coordinator.fresh(offset_ms=40)
            self.coordinator.data['charge_state_charging_state'] = 'Disconnected'

        self.coordinator.on_refresh = disconnected
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('VEHICLE_DISCONNECTED')
        self.assertEqual(self.coordinator.updates, 1)

    async def test_failed_coordinator_update_while_waiting_rejects_the_cached_report(self):
        async def failed_update():
            self.coordinator.last_update_success = False

        self.coordinator.on_refresh = partial(self.coordinator.fresh, offset_ms=40)
        self.clock.on_sleep = failed_update
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('REFRESH_FAILED')

    async def test_malformed_initial_snapshot_can_be_replaced_by_a_successful_read(self):
        self.coordinator.data.update(state=None, charge_state_timestamp=NOW_MS + 1)
        async_call = self.services.async_call

        async def advance_clock_on_publish(*args, **kwargs):
            await async_call(*args, **kwargs)
            self.clock.elapsed += .001

        with patch.object(self.services, 'async_call', advance_clock_on_publish):
            await self.run_service()
        self.assertEqual(self.services.messages[-1]['payload']['observed_at'],
                         '2026-11-14T13:00:00.125Z')
        self.assertEqual(self.coordinator.updates, 1)

    async def test_cancelling_during_the_wait_releases_the_service_without_accepting_data(self):
        entered = asyncio.Event()

        async def blocked_wait():
            entered.set()
            await asyncio.Event().wait()

        self.coordinator.on_refresh = partial(self.coordinator.fresh, offset_ms=40)
        self.clock.on_sleep = blocked_wait
        call = asyncio.create_task(self.run_service())
        try:
            await asyncio.wait_for(entered.wait(), .3)
        finally:
            call.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await call
        self.assertEqual(self.events, [('publish', REQUEST_TOPIC), ('refresh', 0)])

        self.coordinator.on_refresh = self.coordinator.fresh
        self.clock.on_sleep = None
        await self.run_service()
        self.assertEqual(self.services.messages[-1]['payload']['status'], 'ok')

    async def test_stale_online_status_is_refreshed_before_exact_single_wake(self):
        async def refresh():
            if self.coordinator.updates == 1:
                self.coordinator.data['state'] = 'asleep'
            else:
                await self.coordinator.fresh()
        self.coordinator.on_refresh = refresh
        await self.run_service()
        self.assertEqual([event for event in self.events if event[0] == 'wake'],
                         [('wake', 'button.renamed_wake')])
        self.assertEqual(self.events[:3], [('publish', REQUEST_TOPIC), ('refresh', 0),
                                         ('wake', 'button.renamed_wake')])
        refresh_times = [event[1] for event in self.events if event[0] == 'refresh']
        self.assertGreaterEqual(refresh_times[1] - refresh_times[0], 10)
        self.assertEqual(self.services.messages[-1]['payload']['status'], 'ok')

    async def test_missing_disabled_or_other_vehicle_wake_never_calls_a_button(self):
        original = self.wake
        for changes in (None, {'disabled_by': 'user'}, {'unique_id': 'OTHERVIN-wake'},
                        {'config_entry_id': 'other'}, {'device_id': 'other-device'}):
            with self.subTest(changes=changes):
                self.services.messages.clear()
                self.events.clear()
                self.wake = None if changes is None else SimpleNamespace(**{**vars(original), **changes})
                async def asleep():
                    self.coordinator.data['state'] = 'asleep'
                self.coordinator.on_refresh = asleep
                with self.assertRaisesRegex(HAError, 'Aufweck|aufwecken|Wake'):
                    await self.run_service()
                self.assert_error_response('WAKE_UNAVAILABLE')
                self.assertFalse(any(event[0] == 'wake' for event in self.events))
                self.wake = original

    async def test_unchanged_timestamp_times_out_without_restamping_or_repeated_wakes(self):
        async def stale():
            self.coordinator.data = {**DATA, 'state': 'asleep' if self.coordinator.updates == 1 else 'online'}
        self.coordinator.on_refresh = stale
        with self.assertRaisesRegex(HAError, 'Messzeitpunkt'):
            await self.run_service()
        self.assert_error_response('FRESH_SOC_TIMEOUT')
        self.assertLessEqual(self.clock.elapsed, 120)
        self.assertLessEqual(sum(event[0] == 'wake' for event in self.events), 1)
        times = [event[1] for event in self.events if event[0] == 'refresh']
        self.assertTrue(all(b - a >= 10 for a, b in zip(times, times[1:])))

    async def test_disconnected_fresh_vehicle_returns_error(self):
        async def disconnected():
            await self.coordinator.fresh()
            self.coordinator.data['charge_state_charging_state'] = 'Disconnected'
        self.coordinator.on_refresh = disconnected
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('VEHICLE_DISCONNECTED')

    async def test_failed_coordinator_and_wake_return_fixed_errors(self):
        async def failed():
            self.coordinator.last_update_success = False
        self.coordinator.on_refresh = failed
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('REFRESH_FAILED')
        self.services.messages.clear()
        self.coordinator.last_update_success = True
        async def asleep():
            self.coordinator.data['state'] = 'asleep'
        async def failed_wake():
            raise HAError('native wake timed out')
        self.coordinator.on_refresh = asleep
        self.services.on_wake = failed_wake
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('REFRESH_FAILED')

    async def test_unavailable_fleet_is_reported_without_fetch(self):
        self.loaded['tesla_fleet'] = []
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('FLEET_UNAVAILABLE')
        self.assertFalse(any(event[0] == 'refresh' for event in self.events))

    async def test_malformed_coordinator_snapshot_reports_refresh_failure(self):
        async def malformed():
            self.coordinator.data = None
        self.coordinator.on_refresh = malformed
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('REFRESH_FAILED')

    async def test_stale_cached_429_stops_forced_refreshes_with_or_without_retry_after(self):
        for after in (None, 60, 900):
            with self.subTest(after=after):
                self.services.messages.clear()
                self.events.clear()
                self.coordinator._rate_limit_logged = False
                self.coordinator.update_interval = timedelta(seconds=600)
                async def limited():
                    self.coordinator.data = dict(DATA)
                    self.coordinator._rate_limit_logged = True
                    if after is not None:
                        self.coordinator.update_interval = timedelta(seconds=after)
                self.coordinator.on_refresh = limited
                with self.assertRaises(HAError):
                    await self.run_service()
                self.assert_error_response('FLEET_RATE_LIMITED')
                self.assertEqual(sum(event[0] == 'refresh' for event in self.events), 1,
                                 'A cached429 result must never trigger another forced read')
                self.assertFalse(any(event[0] == 'wake' for event in self.events))

    async def test_fresh_report_is_rejected_when_backoff_starts_during_the_read(self):
        for rate_limited, interval, reason in (
            (True, 600, 'FLEET_RATE_LIMITED'),
            (False, 900, 'REFRESH_FAILED'),
        ):
            with self.subTest(reason=reason):
                self.services.messages.clear()
                self.events.clear()
                self.coordinator.update_interval = timedelta(seconds=600)
                if not rate_limited:
                    del self.coordinator._rate_limit_logged

                async def backoff():
                    await self.coordinator.fresh()
                    if rate_limited:
                        self.coordinator._rate_limit_logged = True
                    self.coordinator.update_interval = timedelta(seconds=interval)

                self.coordinator.on_refresh = backoff
                with self.assertRaises(HAError):
                    await self.run_service()
                self.assert_error_response(reason)
                self.assertEqual([event[0] for event in self.events],
                                 ['publish', 'refresh', 'publish'])

    async def test_existing_fleet_backoff_prevents_first_forced_read(self):
        for rate_limited, interval in ((True, 600), (False, 900)):
            with self.subTest(rate_limited=rate_limited, interval=interval):
                self.services.messages.clear()
                self.events.clear()
                self.coordinator._rate_limit_logged = rate_limited
                self.coordinator.update_interval = timedelta(seconds=interval)
                with self.assertRaises(HAError):
                    await self.run_service()
                self.assert_error_response('FLEET_RATE_LIMITED' if rate_limited else 'REFRESH_FAILED')
                self.assertFalse(any(event[0] in ('refresh', 'wake') for event in self.events))

    async def test_post_wake_429_does_not_trigger_a_third_read(self):
        async def refresh():
            self.coordinator.data = {**DATA, 'state': 'asleep' if self.coordinator.updates == 1 else 'online'}
            if self.coordinator.updates > 1:
                self.coordinator._rate_limit_logged = True
                self.coordinator.update_interval = timedelta(seconds=900)
        self.coordinator.on_refresh = refresh
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('FLEET_RATE_LIMITED')
        self.assertEqual(sum(event[0] == 'refresh' for event in self.events), 2)
        self.assertEqual(sum(event[0] == 'wake' for event in self.events), 1)

    async def test_unexpected_fleet_exception_is_sanitized_and_correlated(self):
        async def incompatible():
            raise ValueError('unexpected response contains private diagnostic data')
        self.coordinator.on_refresh = incompatible
        with self.assertRaises(HAError) as raised:
            await self.run_service()
        self.assertNotIn('private diagnostic', str(raised.exception))
        self.assert_error_response('REFRESH_FAILED')

    async def test_equal_request_timestamp_is_not_current_enough(self):
        async def unchanged():
            self.coordinator.data = {**DATA, 'charge_state_timestamp': NOW_MS}
        self.coordinator.on_refresh = unchanged
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('FRESH_SOC_TIMEOUT')

    async def test_hanging_fetch_is_cancelled_within_budget_and_busy_guard_is_released(self):
        helper = sys.modules[self.integration.__name__ + '.refresh']
        cancelled = asyncio.Event()
        async def hanging():
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()
        self.coordinator.on_refresh = hanging
        with patch.object(helper, 'TOTAL_TIMEOUT_SECONDS', .05), \
                patch.object(helper, 'ERROR_REPORT_SECONDS', .01):
            async with asyncio.timeout(.3):
                with self.assertRaises(HAError):
                    await self.run_service()
        self.assertTrue(cancelled.is_set())
        self.assert_error_response('FRESH_SOC_TIMEOUT')
        self.services.messages.clear()
        self.coordinator.on_refresh = self.coordinator.fresh
        await self.run_service()
        self.assertEqual(self.services.messages[-1]['payload']['status'], 'ok')

    async def test_reload_during_wake_does_not_publish_old_coordinator_data(self):
        async def asleep():
            self.coordinator.data['state'] = 'asleep'
        async def reloaded():
            self.entry.runtime_data.vehicles = []
        self.coordinator.on_refresh = asleep
        self.services.on_wake = reloaded
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('FLEET_UNAVAILABLE')

    async def test_mqtt_unavailable_or_request_publish_failure_prevents_fleet_calls(self):
        self.loaded['mqtt'] = []
        with self.assertRaises(HAError):
            await self.run_service()
        self.assertEqual(self.events, [])
        self.loaded['mqtt'] = [object()]
        self.services.fail_publish = lambda data: data['topic'] == REQUEST_TOPIC
        with self.assertRaises(HAError):
            await self.run_service()
        self.assertFalse(any(event[0] == 'refresh' for event in self.events))
        self.assertEqual(self.services.messages[-1]['payload']['reason'], 'MQTT_UNAVAILABLE')

    async def test_success_response_publish_failure_reports_mqtt_error(self):
        self.services.fail_publish = lambda data: json.loads(data['payload']).get('status') == 'ok'
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('MQTT_UNAVAILABLE')

    async def test_reload_during_fetch_or_wake_does_not_mix_vehicle_snapshots(self):
        async def reloaded():
            await self.coordinator.fresh()
            self.entry.runtime_data.vehicles = [SimpleNamespace(vin='TESTVIN', coordinator=self.coordinator)]
        self.coordinator.on_refresh = reloaded
        with self.assertRaises(HAError):
            await self.run_service()
        self.assert_error_response('FLEET_UNAVAILABLE')

    async def test_parallel_click_is_rejected_without_replacing_the_pending_request(self):
        self.assertIn(('ess_tesla_soc', 'refresh_preview'), self.services.registered,
                      'The component must register its explicit preview refresh service')
        entered, release = asyncio.Event(), asyncio.Event()
        async def blocked():
            entered.set()
            await release.wait()
            await self.coordinator.fresh()
        self.coordinator.on_refresh = blocked
        first = asyncio.create_task(self.run_service())
        await entered.wait()
        try:
            with self.assertRaisesRegex(HAError, 'bereits|läuft'):
                await self.run_service()
            self.assertEqual(len(self.services.messages), 1)
        finally:
            release.set()
            await first
        self.assertEqual(len(self.services.messages), 2)


if __name__ == '__main__':
    unittest.main()
