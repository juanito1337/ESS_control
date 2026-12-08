"""Publish timestamped Tesla Fleet SoC to the ESS shadow plan."""

from datetime import datetime, timedelta
import json
import logging

from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import config_validation as cv, entity_registry
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.helpers.typing import ConfigType
import probatio

from .source import FLEET_DOMAIN, TOPIC, select_coordinator, vehicle_report
from .refresh import PreviewRefresh

DOMAIN = "ess_tesla_soc"
SOURCE_ENTITY = "battery_level_entity"
PUBLISH_INTERVAL = timedelta(seconds=30)

CONFIG_SCHEMA = probatio.Schema(
    {DOMAIN: probatio.Schema({probatio.Required(SOURCE_ENTITY): cv.entity_id})},
    extra=probatio.ALLOW_EXTRA,
)

_LOGGER = logging.getLogger(__name__)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register explicit refresh; forward existing snapshots on the passive timer."""
    entity_id = config[DOMAIN][SOURCE_ENTITY]
    registry = entity_registry.async_get(hass)
    refresh = PreviewRefresh(hass, registry, entity_id)
    hass.services.async_register(DOMAIN, "refresh_preview", refresh.async_handle,
                                 schema=probatio.Schema({}))
    publishing = False
    publish_failed = False

    async def publish_sample(now: datetime) -> None:
        nonlocal publishing, publish_failed
        if (publishing or not hass.services.has_service("mqtt", "publish")
                or not hass.config_entries.async_loaded_entries("mqtt")):
            return
        # Resolve on every timer tick so that initial startup and Fleet reloads
        # can finish asynchronously without handing us a stale coordinator.
        entries = hass.config_entries.async_loaded_entries(FLEET_DOMAIN)
        coordinator = select_coordinator(registry.async_get(entity_id), entries)
        report = vehicle_report(getattr(coordinator, "data", None), int(now.timestamp() * 1000))
        if report is None:
            return

        publishing = True
        try:
            await hass.services.async_call("mqtt", "publish", {
                "topic": TOPIC, "payload": json.dumps(report, allow_nan=False), "qos": 1, "retain": False,
            }, blocking=True)
        except (HomeAssistantError, OSError):
            if not publish_failed:
                _LOGGER.warning("Tesla SoC publish failed. The bridge will retry with a fresh snapshot.")
            publish_failed = True
        else:
            publish_failed = False
        finally:
            publishing = False

    async_track_time_interval(hass, publish_sample, PUBLISH_INTERVAL,
                              name=DOMAIN, cancel_on_shutdown=True)
    return True
