"""Convert a Tesla Fleet charge-state snapshot to the ESS MQTT contract."""

from collections.abc import Mapping
from datetime import datetime, timezone

FLEET_DOMAIN = "tesla_fleet"
TOPIC = "ess_control/cerbo/telemetry/tesla_soc"
MAX_AGE_MS = 15 * 60 * 1000
CABLE_TYPES = frozenset({"IEC", "SAE", "GB_AC", "GB_DC", "SNA"})


def select_vehicle(entity, loaded_entries):
    """Match the configured native Battery level sensor to its one Fleet vehicle."""
    if (entity is None or entity.platform != FLEET_DOMAIN or entity.domain != "sensor"
            or entity.disabled_by is not None):
        return None

    matches = []
    for entry in loaded_entries:
        if entity.config_entry_id != entry.entry_id:
            continue
        # Fleet entity unique IDs and runtime_data are integration-internal.
        runtime = getattr(entry, "runtime_data", None)
        vehicles = getattr(runtime, "vehicles", None)
        if not isinstance(vehicles, (list, tuple)):
            continue
        for vehicle in vehicles:
            vin = getattr(vehicle, "vin", None)
            if vin and entity.unique_id == f"{vin}-charge_state_battery_level":
                matches.append(vehicle)
    return matches[0] if len(matches) == 1 else None


def select_coordinator(entity, loaded_entries):
    """Return the exact selected vehicle's coordinator for passive forwarding."""
    return getattr(select_vehicle(entity, loaded_entries), "coordinator", None)


def vehicle_report(data, now_ms):
    """Use Tesla's own charge-state timestamp for freshness and serialization."""
    if not isinstance(data, Mapping):
        return None
    cable = data.get("charge_state_conn_charge_cable")
    if (not isinstance(cable, str) or cable not in CABLE_TYPES
            or data.get("charge_state_charging_state") == "Disconnected"):
        return None
    soc = data.get("charge_state_usable_battery_level")
    observed_ms = data.get("charge_state_timestamp")
    if (type(soc) not in (float, int) or not 0 <= soc <= 100
            or type(observed_ms) is not int or observed_ms < 0
            or not 0 <= now_ms - observed_ms < MAX_AGE_MS):
        return None
    seconds, milliseconds = divmod(observed_ms, 1000)
    try:
        observed = datetime.fromtimestamp(seconds, timezone.utc).replace(microsecond=milliseconds * 1000)
    except (ValueError, OverflowError, OSError):
        return None
    return {"schema_version": 1, "soc": soc, "cable_connected": True,
            "observed_at": observed.isoformat(timespec="milliseconds").replace("+00:00", "Z")}
