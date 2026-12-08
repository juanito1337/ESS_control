"""Perform an explicitly requested Fleet read for the display-only preview."""

from asyncio import sleep, timeout
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
import json
from time import monotonic
from uuid import uuid4

from homeassistant.exceptions import HomeAssistantError

from .source import FLEET_DOMAIN, select_vehicle, vehicle_report

REQUEST_TOPIC = "ess_control/cerbo/preview/tesla/replan"
RESPONSE_TOPIC = "ess_control/cerbo/preview/tesla/soc/response"
TOTAL_TIMEOUT_SECONDS = 120
ERROR_REPORT_SECONDS = 5
REFRESH_GAP_SECONDS = 10

ERROR_MESSAGES = {
    "FLEET_UNAVAILABLE": "Das konfigurierte Tesla-Fleet-Fahrzeug ist nicht eindeutig verfügbar. Bitte die Battery-level-Entität und Tesla Fleet prüfen.",
    "FLEET_RATE_LIMITED": "Tesla begrenzt derzeit die Abfragen. Bitte nach der Wartezeit erneut versuchen.",
    "WAKE_UNAVAILABLE": "Die Aufweck-Schaltfläche dieses Tesla ist nicht verfügbar. Das Fahrzeug bitte manuell aufwecken oder die vorhandene Wake-Berechtigung und Entität prüfen.",
    "REFRESH_FAILED": "Der aktuelle Tesla-Ladestand konnte nicht abgefragt werden. Bitte Tesla Fleet und die Fahrzeugverbindung prüfen.",
    "FRESH_SOC_TIMEOUT": "Tesla hat rechtzeitig keinen neuen Ladestand mit einem Messzeitpunkt nach der Anforderung geliefert. Bitte das Fahrzeug prüfen und erneut versuchen.",
    "VEHICLE_DISCONNECTED": "Tesla meldet ein abgezogenes Ladekabel. Die Vorschau wurde nicht neu geplant.",
    "MQTT_UNAVAILABLE": "Die Vorschau-Anforderung oder Antwort konnte nicht über MQTT gesendet werden. Bitte die MQTT-Verbindung prüfen.",
}


def _utc_ms():
    return int(datetime.now(timezone.utc).timestamp() * 1000)


def _iso_ms(timestamp_ms):
    seconds, milliseconds = divmod(timestamp_ms, 1000)
    return datetime.fromtimestamp(seconds, timezone.utc).replace(
        microsecond=milliseconds * 1000).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class _RefreshError(Exception):
    def __init__(self, reason):
        self.reason = reason
        super().__init__(reason)


def _fresh_vehicle_report(data, requested_ms):
    now_ms = _utc_ms()
    observed = data.get("charge_state_timestamp")
    if type(observed) is not int or not requested_ms < observed <= now_ms:
        return None
    if data.get("charge_state_charging_state") == "Disconnected":
        raise _RefreshError("VEHICLE_DISCONNECTED")
    return vehicle_report(data, now_ms)


class PreviewRefresh:
    """Serialize user requests; never issue a charging command or synthesize SoC."""

    def __init__(self, hass, registry, entity_id):
        self.hass = hass
        self.registry = registry
        self.entity_id = entity_id
        self.busy = False

    def _mqtt_available(self):
        return (self.hass.services.has_service("mqtt", "publish")
                and bool(self.hass.config_entries.async_loaded_entries("mqtt")))

    def _vehicle(self):
        vehicle = select_vehicle(self.registry.async_get(self.entity_id),
                                 self.hass.config_entries.async_loaded_entries(FLEET_DOMAIN))
        if vehicle is None or not callable(getattr(getattr(vehicle, "coordinator", None), "async_refresh", None)):
            raise _RefreshError("FLEET_UNAVAILABLE")
        return vehicle

    def _same_vehicle(self, vehicle, coordinator):
        current = self._vehicle()
        if current is not vehicle or current.coordinator is not coordinator:
            raise _RefreshError("FLEET_UNAVAILABLE")

    def _check_backoff(self, coordinator):
        # Pinned Fleet 2026.11.1 catches 429 and returns cached data as a success.
        # Its flag also covers 429 responses without a Retry-After interval.
        if getattr(coordinator, "_rate_limit_logged", False) is True:
            raise _RefreshError("FLEET_RATE_LIMITED")
        interval = getattr(coordinator, "update_interval", None)
        if isinstance(interval, timedelta) and interval != timedelta(seconds=600):
            # Respect changed polling/sleep-protection intervals without claiming 429.
            raise _RefreshError("REFRESH_FAILED")

    async def _publish(self, topic, payload, context):
        if not self._mqtt_available():
            raise _RefreshError("MQTT_UNAVAILABLE")
        try:
            await self.hass.services.async_call("mqtt", "publish", {
                "topic": topic, "payload": json.dumps(payload, allow_nan=False),
                "qos": 1, "retain": False,
            }, blocking=True, context=context)
        except Exception as err:
            raise _RefreshError("MQTT_UNAVAILABLE") from err

    def _wake_entity_id(self, vehicle):
        sensor = self.registry.async_get(self.entity_id)
        wake_id = self.registry.async_get_entity_id("button", FLEET_DOMAIN, f"{vehicle.vin}-wake")
        wake = self.registry.async_get(wake_id) if wake_id else None
        if (wake is None or wake.platform != FLEET_DOMAIN or wake.domain != "button"
                or wake.disabled_by is not None or wake.unique_id != f"{vehicle.vin}-wake"
                or wake.config_entry_id != sensor.config_entry_id
                or not sensor.device_id or wake.device_id != sensor.device_id
                or not self.hass.services.has_service("button", "press")):
            raise _RefreshError("WAKE_UNAVAILABLE")
        return wake_id

    async def _fresh_report(self, requested_ms, deadline, context):
        vehicle = self._vehicle()
        coordinator = vehicle.coordinator
        woke = False
        next_refresh = monotonic()
        while True:
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise _RefreshError("FRESH_SOC_TIMEOUT")
            if next_refresh > monotonic():
                await sleep(min(next_refresh - monotonic(), remaining))
                self._same_vehicle(vehicle, coordinator)
                if monotonic() >= deadline:
                    raise _RefreshError("FRESH_SOC_TIMEOUT")
            self._same_vehicle(vehicle, coordinator)
            self._check_backoff(coordinator)
            if coordinator.last_update_success:
                # A Tesla timestamp that was just ahead of our clock may now be valid.
                data = coordinator.data
                if isinstance(data, Mapping) and isinstance(data.get("state"), str):
                    report = _fresh_vehicle_report(data, requested_ms)
                    if report is not None:
                        return report
            try:
                # This public method awaits a real, serialized coordinator read.
                # async_request_refresh/update_entity may only schedule a debounced one.
                await coordinator.async_refresh()
            except (HomeAssistantError, OSError) as err:
                raise _RefreshError("REFRESH_FAILED") from err
            next_refresh = monotonic() + REFRESH_GAP_SECONDS
            self._same_vehicle(vehicle, coordinator)
            if not coordinator.last_update_success:
                raise _RefreshError("REFRESH_FAILED")
            data = coordinator.data
            if not isinstance(data, Mapping) or not isinstance(data.get("state"), str):
                raise _RefreshError("REFRESH_FAILED")
            report = _fresh_vehicle_report(data, requested_ms)
            self._check_backoff(coordinator)
            if report is not None:
                return report
            if data.get("state") != "online" and not woke:
                wake_id = self._wake_entity_id(vehicle)
                woke = True
                try:
                    await self.hass.services.async_call("button", "press", {
                        "entity_id": wake_id,
                    }, blocking=True, context=context)
                except (HomeAssistantError, OSError) as err:
                    raise _RefreshError("REFRESH_FAILED") from err
                self._same_vehicle(vehicle, coordinator)

    async def async_handle(self, call):
        """Publish the request first, then one correlated result within 120 seconds."""
        if self.busy:
            raise HomeAssistantError("Die Tesla-Ladestandabfrage läuft bereits. Bitte auf das Ergebnis warten.")
        self.busy = True
        requested_ms = _utc_ms()
        request_id = uuid4().hex
        started = monotonic()
        work_deadline = started + TOTAL_TIMEOUT_SECONDS - ERROR_REPORT_SECONDS
        context = call.context
        stage = "mqtt"
        failure = None
        try:
            try:
                async with timeout(TOTAL_TIMEOUT_SECONDS - ERROR_REPORT_SECONDS):
                    await self._publish(REQUEST_TOPIC, {
                        "schema_version": 1, "request_id": request_id,
                        "requested_at": _iso_ms(requested_ms),
                    }, context)
                    stage = "fleet"
                    report = await self._fresh_report(requested_ms, work_deadline, context)
                    stage = "mqtt"
                    await self._publish(RESPONSE_TOPIC, {
                        **report, "request_id": request_id, "status": "ok",
                    }, context)
            except _RefreshError as err:
                failure = err.reason
            except TimeoutError:
                failure = "FRESH_SOC_TIMEOUT" if stage == "fleet" else "MQTT_UNAVAILABLE"
            except Exception:
                # Incompatible Fleet data or an external service error must not
                # leak raw diagnostics or leave the correlated request pending.
                failure = "REFRESH_FAILED" if stage == "fleet" else "MQTT_UNAVAILABLE"
            if failure is not None:
                # Keep the reporting allowance inside the original service budget.
                remaining = started + TOTAL_TIMEOUT_SECONDS - monotonic()
                if remaining > 0 and self._mqtt_available():
                    try:
                        async with timeout(min(ERROR_REPORT_SECONDS, remaining)):
                            await self._publish(RESPONSE_TOPIC, {
                                "schema_version": 1, "request_id": request_id,
                                "status": "error", "reason": failure,
                            }, context)
                    except (_RefreshError, TimeoutError):
                        pass
                raise HomeAssistantError(ERROR_MESSAGES[failure]) from None
        finally:
            self.busy = False
