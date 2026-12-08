# House battery comparison chart and Tesla planning feedback

Compute a read-only house battery charge estimate using current SoC and the confirmed house price ceiling. List every qualifying published window. Allocate only the cheapest needed energy, with time-order ties and an unfilled remainder if the horizon is insufficient. Continue using Dynamic ESS as the house controller.

- Extend the passive Victron inputs with the configured capacity, max AC charging power and system efficiency. Allow explicitly configured preview-only overrides. Keep legacy status and add a bounded forecast with source expiry.
- Render Tibber, the price ceiling, eligible windows, selected charging and simulated SoC in an optional local Home Assistant card. Keep the existing native cards usable without its resource. Add full-window and energy feedback to the native comparison card.
- Show the accepted Tesla price and the expired deadline in the native Tesla preview. Verify Node-RED integration against consecutive settings and SoC changes. Test and package both updates locally.
