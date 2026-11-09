"""Small, deterministic model for the HA APIs used by these shipped templates.

This is NOT Home Assistant, a configuration schema validator, its template engine,
an MQTT broker, a recorder, or a frontend/runtime acceptance test. Jinja parsing
and rendering are real; the supplied state/time/conversion APIs model only the
subset exercised here. No state subscriptions, scheduling, expiry, registry
collisions, MQTT callback ordering or native-result conversion are simulated.
Test-local time defaults to Europe/Berlin, as required by this dashboard.
"""

from datetime import datetime, timedelta, timezone
import math
import json
import re
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

from jinja2 import FileSystemLoader, StrictUndefined, UndefinedError
from jinja2.sandbox import ImmutableSandboxedEnvironment


LOCAL_ZONE = ZoneInfo("Europe/Berlin")
_MISSING = object()


class _States:
    def __init__(self, values, attributes):
        self.values = values
        self.attributes = attributes

    def __call__(self, entity_id):
        return self.values.get(entity_id, 'unknown')

    def __getitem__(self, entity_id):
        if entity_id not in self.values:
            return None
        return SimpleNamespace(attributes=self.attributes.get(entity_id, {}))


def _number(value):
    try:
        return math.isfinite(float(value))
    except (TypeError, ValueError, OverflowError, UndefinedError):
        return False


def _float(value, default=_MISSING):
    try:
        return float(value)
    except (TypeError, ValueError, OverflowError, UndefinedError):
        if default is not _MISSING:
            return default
        raise ValueError(f"Invalid float input: {value!r}")


def _int(value, default=_MISSING, base=10):
    try:
        return int(value, base) if isinstance(value, str) else int(value)
    except (TypeError, ValueError, OverflowError, UndefinedError):
        try:
            return int(float(value))
        except (TypeError, ValueError, OverflowError, UndefinedError):
            if default is not _MISSING:
                return default
            raise ValueError(f"Invalid int input: {value!r}")


def _as_datetime(value, default=None):
    if isinstance(value, datetime):
        return value
    try:
        if isinstance(value, str):
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return datetime.fromtimestamp(value, timezone.utc)
    except (TypeError, ValueError, OverflowError, OSError):
        pass
    return default


def _as_local(value):
    if not isinstance(value, datetime):
        raise TypeError("as_local requires datetime input")
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(LOCAL_ZONE)


def _as_timestamp(value, default=_MISSING):
    parsed = _as_datetime(value)
    if parsed is not None:
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=LOCAL_ZONE)
        return parsed.timestamp()
    if default is not _MISSING:
        return default
    raise ValueError(f"Invalid timestamp input: {value!r}")


def render_template(template, *, states=None, attributes=None, now=None,
                    value_json=None, value=None, config=None) -> str:
    """Render with explicit entityID→state/attribute inputs and an aware clock.

    The returned text intentionally remains text; MQTT None→unknown handling is
    an HA integration behavior, not implemented by this helper. The state
    model supports ``states(entity_id)`` and ``states[entity_id].attributes``.
    Jinja's normal filters/tests, plus the small HA API subset below, are exposed.
    """
    state_values = {} if states is None else states
    attribute_values = {} if attributes is None else attributes
    clock_value = datetime.now(LOCAL_ZONE) if now is None else now
    if not isinstance(clock_value, datetime) or clock_value.tzinfo is None:
        raise ValueError("now must be an aware datetime")
    # Native HA custom templates are loaded from config/custom_templates. This
    # loader points only to the shipped equivalent, not an alternate test macro.
    environment = ImmutableSandboxedEnvironment(
        undefined=StrictUndefined,
        loader=FileSystemLoader(Path(__file__).resolve().parents[1] / "custom_templates"))
    environment.filters.update({
        "float": _float, "int": _int, "as_datetime": _as_datetime,
        "as_timestamp": _as_timestamp, "as_local": _as_local,
        # Documented HA JSON text filters; no native-result conversion is modeled.
        "to_json": json.dumps, "from_json": json.loads,
    })
    environment.tests['match'] = lambda value, pattern: re.match(pattern, value) is not None
    environment.globals.update({
        "states": _States(state_values, attribute_values),
        "state_attr": lambda entity_id, name: attribute_values.get(entity_id, {}).get(name),
        "now": lambda: clock_value.astimezone(LOCAL_ZONE),
        "timedelta": timedelta,
        "as_datetime": _as_datetime, "as_timestamp": _as_timestamp,
        "as_local": _as_local, "is_number": _number,
        "config": SimpleNamespace(time_zone="Europe/Berlin") if config is None else config,
    })
    # An absent/invalid JSON payload is not made into an apparently valid mapping.
    context = {"value": value}
    if value_json is not None:
        context["value_json"] = value_json
    return environment.from_string(template).render(context)
