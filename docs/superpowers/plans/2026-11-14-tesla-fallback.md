# Tesla fallback preview

Aim for a configurable Tesla charge level (initially 50%) within a fixed window from an observed plug-in (initially 6 hours). Estimate required grid energy from real Tesla SoC, the configured usable capacity and 90% charging efficiency. Select the cheapest published slots, allowing prices above the existing preferred cap only for missing energy. Wait for complete prices before comparing the full window. Keep the existing mobility plan and all control paths unchanged.

1. Add a pure plug observer, strict Tesla SoC intake and cheapest-slot planner; cover boundaries and unavailable inputs with local tests.
2. Extend acknowledged settings in Node-RED with backward-compatible journal reads; add confirmed Home Assistant settings and a distinct fallback preview.
3. Add a Home Assistant bridge using the official Tesla Fleet integration's charge-state timestamp. Provide a separate optional helper for manual reporting without Fleet.
4. Generate the read-only flow, verify the end-to-end projection locally and deliver the update. Do not deploy or run a wallbox test on the installation.
