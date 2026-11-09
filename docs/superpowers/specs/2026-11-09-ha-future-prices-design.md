# Published Tibber prices in Home Assistant

The ESS Shadow dashboard shows upcoming Tibber price intervals for the current
and following Berlin calendar day. A native Strompreise view keeps the full
list accessible alongside the existing charging plan. Each day shows the
published intervals that have yet to start, their local times and the total
price in EUR/kWh. The existing overview still shows the running interval.
Dates and time-zone offsets distinguish repeated clock times at fall-back.
Absent tomorrow prices and unavailable data have distinct messages.

Use the normalized response from the existing poll, including a valid partial
horizon. A compact additive field on the existing status message carries
prices and the first future timestamp at a uniform cadence. The status
heartbeat and source expiry bound display. The observer requires a ready
ledger to publish status, and a published invalid charging plan or absent car
does not prevent price display. Keep the existing schema version, QoS, topics,
MQTT sensors and recorder exclusions. Prices are the published totals,
including zero, negative and above-cap values. No estimated prices or extra
Tibber requests. No changes to charging decisions, hardware paths, persistence
or credential handling.
