# Dynamic ESS and Tesla in Home Assistant

Victron VRM stays in charge of the house battery. Node-RED reads the local schedule used by Cerbo in Auto mode, and Home Assistant displays it with the Tesla preview and Tibber. A rising battery target indicates possible concurrent battery charging. The local schedule cannot establish grid contribution. An optional authenticated VRM read adds a whole-site import forecast. In the Tesla preview, prefer to avoid these periods at equal prices, preserve the deadline and keep normal tariff order across available capacity at different prices.

### Task 1. Read the local Dynamic ESS schedule

- Add generated Victron Custom Input nodes for the fixed singleton mode and status paths and the schedule table. Gate VRM reporting on Auto and fresh active state. Bound the schedule, reject overlapping or expired rows, hide a schedule while its values are changing, tolerate older SoC fields and stop coverage at a gap.
- Optionally read the aggregate grid forecast over a fixed VRM GET route, validate correlation and 15-minute windows, and expire it after ten minutes. Read current grid and battery watts separately from planned quantities.
- Project mode, observation time, current target, coverage and per-interval target direction into the existing MQTT status. Prove the fixed read-only paths and projection with a generated-flow replay and targeted tests.

### Task 2. Coordinate the Tesla preview

- Use verified target trends as the equal-price tie-breaker in the existing Tesla fallback preview. Report estimated EV kWh in overlapping periods or missing schedule evidence. Keep optional fields compatible with old payloads.
- Use the highest estimated grid import across fully covered tariff windows for a conservative aggregate planning reserve while retaining existing phase limits.
- Test identical prices, more expensive alternatives, overlap and incomplete input against the existing deadline, tariff, and energy behavior.

### Task 3. Build the dashboard

- Refresh the native Home Assistant planning view. Show Tesla data age, EV power and session, house SoC, minimum SoC, Dynamic ESS status and target, tariff, and a comparison on the same timeline. Keep price controls, diagnostics and historical graphs.
- Test fresh and missing schedules in the rendered templates. Rebuild the Node-RED export and generate the paired update package. Verify both suites and package checksums locally.
