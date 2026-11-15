"""Verify Tesla charge-state conversion and vehicle selection using Fleet-shaped data."""

from datetime import datetime, timezone
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

COMPONENT = Path(__file__).resolve().parents[1] / 'custom_components' / 'ess_tesla_soc'
NOW_MS = 1794661200123
DATA = {
    'charge_state_timestamp': 1794660600123,
    'charge_state_battery_level': 78,
    'charge_state_usable_battery_level': 77,
    'charge_state_conn_charge_cable': 'IEC',
    'charge_state_charging_state': 'Stopped',
}


class TeslaFleetSourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = spec_from_file_location('ess_tesla_soc_source', COMPONENT / 'source.py')
        cls.source = module_from_spec(spec)
        spec.loader.exec_module(cls.source)

    def test_live_read_uses_original_tesla_timestamp_for_same_soc_and_reconnects(self):
        sample = self.source.vehicle_report(DATA, NOW_MS)
        self.assertEqual(sample, {'schema_version': 1, 'soc': 77, 'cable_connected': True,
                                  'observed_at': '2026-11-14T12:50:00.123Z'})
        self.assertEqual(self.source.vehicle_report(DATA, NOW_MS + 1000), sample)
        newer = self.source.vehicle_report({**DATA, 'charge_state_timestamp': NOW_MS}, NOW_MS)
        self.assertEqual(newer, {**sample, 'observed_at': '2026-11-14T13:00:00.123Z'})

    def test_unknown_cable_and_disconnected_state_do_not_publish(self):
        for cable in ('<invalid>', '', None, 'Unknown', True):
            with self.subTest(cable=cable):
                self.assertIsNone(self.source.vehicle_report({**DATA, 'charge_state_conn_charge_cable': cable}, NOW_MS))
        disconnected = {**DATA, 'charge_state_charging_state': 'Disconnected'}
        self.assertIsNone(self.source.vehicle_report(disconnected, NOW_MS))

    def test_no_report_when_only_the_total_battery_level_is_available(self):
        data = DATA.copy()
        del data['charge_state_usable_battery_level']
        self.assertIsNone(self.source.vehicle_report(data, NOW_MS))

    def test_stale_future_malformed_and_missing_values_do_not_publish(self):
        for instant in (NOW_MS - 900_000, NOW_MS + 1, NOW_MS // 1000, '1794660600123', True, None):
            with self.subTest(instant=instant):
                self.assertIsNone(self.source.vehicle_report({**DATA, 'charge_state_timestamp': instant}, NOW_MS))
        for soc in (float('nan'), float('inf'), True, -1, 101, '50', None):
            with self.subTest(soc=soc):
                self.assertIsNone(self.source.vehicle_report({**DATA, 'charge_state_usable_battery_level': soc}, NOW_MS))
        self.assertIsNone(self.source.vehicle_report({}, NOW_MS))
        self.assertIsNone(self.source.vehicle_report(None, NOW_MS))

    def test_only_exact_single_vehicle_from_the_selected_fleet_entry_is_accepted(self):
        entry = SimpleNamespace(entry_id='selected', runtime_data=SimpleNamespace(vehicles=[]))
        vehicle = SimpleNamespace(vin='TESTVIN', coordinator=object())
        other = SimpleNamespace(vin='OTHER', coordinator=object())
        entry.runtime_data.vehicles.extend((other, vehicle))
        sensor = SimpleNamespace(platform='tesla_fleet', domain='sensor', disabled_by=None,
                                 config_entry_id=entry.entry_id, unique_id='TESTVIN-charge_state_battery_level')
        self.assertIs(self.source.select_coordinator(sensor, [entry]), vehicle.coordinator)
        self.assertIsNone(self.source.select_coordinator(sensor, []))
        for invalid in (None, SimpleNamespace(**{**vars(sensor), 'platform': 'teslemetry'}),
                        SimpleNamespace(**{**vars(sensor), 'unique_id': 'TESTVIN-charge_state_usable_battery_level'}),
                        SimpleNamespace(**{**vars(sensor), 'disabled_by': 'user'})):
            self.assertIsNone(self.source.select_coordinator(invalid, [entry]))
        entry.runtime_data.vehicles.append(vehicle)
        self.assertIsNone(self.source.select_coordinator(sensor, [entry]))
        self.assertIsNone(self.source.select_coordinator(sensor, [SimpleNamespace(entry_id='selected')]))
        entry.runtime_data.vehicles = None
        self.assertIsNone(self.source.select_coordinator(sensor, [entry]))


class TeslaFleetRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_late_fleet_setup_mqtt_retry_and_replay_keep_the_original_timestamp(self):
        clock = datetime.fromtimestamp(NOW_MS / 1000, timezone.utc)
        coordinator = SimpleNamespace(data=DATA)
        vehicle = SimpleNamespace(vin='TESTVIN', coordinator=coordinator)
        sensor = SimpleNamespace(platform='tesla_fleet', domain='sensor', disabled_by=None,
                                 config_entry_id='selected', unique_id='TESTVIN-charge_state_battery_level')
        entry = SimpleNamespace(entry_id='selected', runtime_data=SimpleNamespace(vehicles=[vehicle]))
        entity_registry = Mock()
        entity_registry.async_get.return_value.async_get.return_value = sensor
        interval = Mock()
        class BrokerError(Exception):
            pass
        services = Mock()
        services.has_service.return_value = False
        services.async_call = AsyncMock(side_effect=[BrokerError, None, None])
        config_entries = Mock()
        loaded = {'mqtt': [], 'tesla_fleet': []}
        config_entries.async_loaded_entries.side_effect = loaded.__getitem__
        hass = SimpleNamespace(services=services, config_entries=config_entries)
        fake_modules = {
            'homeassistant.core': SimpleNamespace(HomeAssistant=object),
            'homeassistant.exceptions': SimpleNamespace(HomeAssistantError=BrokerError),
            'homeassistant.helpers': SimpleNamespace(config_validation=Mock(), entity_registry=entity_registry),
            'homeassistant.helpers.event': SimpleNamespace(async_track_time_interval=interval),
            'homeassistant.helpers.typing': SimpleNamespace(ConfigType=dict),
            'probatio': Mock(),
        }
        spec = spec_from_file_location('ess_tesla_soc_test_component', COMPONENT / '__init__.py')
        integration = module_from_spec(spec)
        with patch.dict(sys.modules, {**fake_modules, spec.name: integration}):
            spec.loader.exec_module(integration)
            self.assertTrue(await integration.async_setup(hass, {
                'ess_tesla_soc': {'battery_level_entity': 'sensor.test_battery'},
            }))

        tick, delay = interval.call_args.args[1:]
        self.assertEqual(delay.total_seconds(), 30)
        await tick(clock)
        services.async_call.assert_not_awaited()
        services.has_service.return_value = True
        loaded['tesla_fleet'] = [entry]
        await tick(clock)
        services.async_call.assert_not_awaited()
        loaded['mqtt'] = [object()]
        with self.assertLogs(integration.__name__, level='WARNING'):
            await tick(clock)
        await tick(clock)
        await tick(clock)
        self.assertEqual(services.async_call.await_count, 3)
        for call in services.async_call.await_args_list:
            domain, service, data = call.args
            self.assertEqual((domain, service, call.kwargs), ('mqtt', 'publish', {'blocking': True}))
            self.assertEqual((data['topic'], data['qos'], data['retain']),
                             ('ess_control/cerbo/telemetry/tesla_soc', 1, False))
            self.assertEqual(json.loads(data['payload']), {
                'schema_version': 1, 'soc': 77, 'observed_at': '2026-11-14T12:50:00.123Z',
                'cable_connected': True,
            })
        entity_registry.async_get.return_value.async_get.assert_called_with('sensor.test_battery')
        config_entries.async_loaded_entries.assert_called_with('tesla_fleet')
