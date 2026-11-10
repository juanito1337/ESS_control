# Hausakku-Vorschau implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Display the house-battery minimum SoC proposal and operator-configured price limits in the existing passive Shadow package.

**Architecture:** Keep one heartbeat on the existing MQTT status topic. Keep the current EV plan and ledger path. Evaluate the house-battery proposal separately from EV readiness using the same published tariff and two original SoC measurements.

**Spec:** docs/superpowers/specs/2026-11-10-house-battery-preview.md

## Producer

- [x] Validate a finite configurable EV price cap in the existing Shadow configuration and use it in candidate selection. Preserve default 0.30 for existing inputs. Accept zero and negative caps.
- [x] Add local fields EV_MAX_PRICE_EUR_PER_KWH, HOUSE_BATTERY_TARGET_MIN_SOC (80) and HOUSE_BATTERY_MAX_PRICE_EUR_PER_KWH (unset). Project both limits and the house preview on status. Use the validated contiguous tariff horizon, original SoC timestamps and expiry. Select the first consecutive qualifying window. Schedule the return to the observed minimum at its end. House config/freshness failures stay independent of the EV plan.
- [x] Exercise boundaries, missing tomorrow, configuration, data expiry and actual generated graph publication. Regenerate only the Shadow artifact.

## Home Assistant and package

- [x] Add a native Hausakku status card next to the EV status in Preise & Ladeplan. Use existing MQTT bridge attributes, Berlin times and fresh status. Display input values and threshold, planned change and return. When a house preview is unavailable, provide its scoped reason and keep prices accessible.
- [x] Show configured EV price cap in the existing EV summary when available. Verify current, future, stale, disabled, malformed, DST and legacy display.
- [x] Document configuration and package verified Shadow and Home Assistant files with the existing private binding helper. Verify locally. Live acceptance stays with the operator.
