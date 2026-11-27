# Proposal: which DATOMS parameters feed the energy box (Q60)

- **Status:** proposal, awaiting Ahmed. **Nothing is seeded.** Once Ahmed confirms or edits the list, a later migration sets `telemetry.parameter.category = 'energy'` for the listed `(category, key)` pairs and sets the setting `display.energy_parameter_category` to `"energy"` (it can also seed `display.offline_after_seconds`, Q60).
- **Source:** `docs/source/datoms-parameters.md` (DATOMS list of 12 Oct 2026). Keys are matched per DATOMS category, because the same key means different things per category (ADR 0011). Fixtures in `packages/datoms-client/fixtures/` use the same keys.
- **How it is used:** `GET /v1/projects/{id}/energy/summary` and `.../energy/assets` return, for each energy-category asset, the latest value of every parameter tagged here, exactly as reported, with `ts`. Nothing is summed, averaged or derived (hard rule 1, Q3). The tag only decides which reported values the box shows.
- **Rule used to choose:** show the few headline values a site manager reads in the energy ribbon (R-25: DG state and load, energy produced or used, solar generation, mains figures, fuel). Everything else stays available in the device card and the data explorer; it is not hidden by being untagged.
- **Never tagged:** the position keys `lat` and `long` (Q55, location privacy). The API also drops position keys from energy values for withheld categories.

## DG Set (asset type `diesel_generator`)

| Key | Name | Unit | Why |
|---|---|---|---|
| `watt` | Generator Total Active Power | kW | The DG load now (R-25 "energy load"). |
| `apow` | Generator Total Apparent Power | kVA | Load against the rated kVA. |
| `load_percentage` | Load Percentage | % | DATOMS's own load figure. |
| `enrg` | Generator Active Energy | kWh | Energy produced, as the DG meter counts it. |
| `calculated_energy` | Energy Generation | kWh | DATOMS-calculated energy produced (shown as DATOMS gives it). |
| `pf` | Generator Avg Power Factor | (none) | Power quality headline. |
| `hz` | Generator Avg Frequency | Hz | Basic health of the supply. |
| `volt` | Generator Avg L-N Voltage | V | Basic health of the supply. |
| `curr` | Load Avg Current | A | Load current. |
| `fuel` | Fuel Level | % | Fuel on site (R-25 fuel). |
| `fuel_rate` | Fuel Rate | L/h | Current consumption. |
| `fuel_consumption` | Fuel Consumption | L | Consumption as DATOMS reports it. |
| `rnhr` | Run Hour | Hr | Running time, with the DG running state from the DATOMS status. |
| `mt_power` | Mains Total Active Power | kW | Mains side of the DG panel (mains-to-DG, R-25). |
| `mt_energy` | Mains Active Energy | kWh | Mains energy, as reported. |

Left out on purpose: per-phase powers, currents and voltages (`gpow_*`, `gapow_*`, `grpow_*`, `cur_i*`, `mpow_*`, `mcur_*`, `mapow_*`, `mrpow_*`; detail, not headline), reactive and apparent energies (`ga_energy`, `gr_energy`, `ma_energy`, `mr_energy`; engineering values), reactive powers (`rpow`, `mr_power`), mains voltage, current and power factor (`mvol`, `mcurr`, `mt_pf`), engine health (`rpm`, `temp`, `press`, `vbat`, `cool_lvl`, `eng_oil_lvl`, filter pressures, DEF, `rm_temp`, `amb_temp`), all fuel fill and drain event fields (`fuel_filled*`, `fuel_filling_*`, `fuel_theft*`, `fuel_drain_*`, `fuel_consume`, `fuel_pressure`, offline trip), alarm and state flags (`gt_*`, `com_*`, `mc_st`, `under_maintenance`, `dg_lock_status`, `is_moving`; these are DATOMS states, shown elsewhere), counters (`no_of_trips`, `no_of_estops`, `ser_due_hr`, `calculated_idle_hour`, `mrun_hr`), `fuel_efficiency` (`calculated_energy_p_fuel_consumption`), `lat` and `long` (privacy).

## AC Sub-Meter (asset type `mains`)

| Key | Name | Unit | Why |
|---|---|---|---|
| `mt_power` | Total Active Power | kW | Mains load now. |
| `mt_energy` | Active Energy | kWh | Mains energy used, as the meter counts it. |
| `ma_power` | Total Apparent Power | kVA | Load in kVA. |
| `mt_pf` | Avg Power Factor | (none) | Power quality headline. |
| `mfreq` | Avg Frequency | Hz | Basic health of the supply. |
| `mvol` | Avg L-N Voltage | V | Basic health of the supply. |
| `mcurr` | Average Phase Current | A | Load current. |

Left out: per-phase and line-to-line voltages and currents, per-phase powers and power factors, reactive power and energy, apparent energy, `tot_curr`, `mrun_hr`, `mvolt_p`.

## Solar Inverter (asset type `solar`)

| Key | Name | Unit | Why |
|---|---|---|---|
| `inv_power` | Inverter Total Power | kW | Solar generation now (R-25 "solar generation"). |
| `sol_enrg` | Solar Generation | kWh | Energy generated, as reported. |
| `calculated_sol_enrg` | Solar Energy | kWh | DATOMS-calculated solar energy (shown as DATOMS gives it). |
| `freq` | Inverter Frequency | Hz | Basic health. |
| `mt_pf` | AC Average Power Factor | (none) | Power quality headline. |

Left out: per-phase AC powers, voltages and currents, `mvol`, `mcurr`, apparent and reactive energy and power.

## Fuel Tank (asset type `fuel_tank`)

| Key | Name | Unit | Why |
|---|---|---|---|
| `fuel` | Fuel Level | % | Tank level. |
| `fuel_litre` | Fuel (Litre) | L | Tank level in litres. |
| `fuel_consumption` | Fuel Consumption (Dispensed) | L | Fuel dispensed, as reported. |

Left out: `fuel_filled` (an event figure). Whether fuel tanks belong in the energy box at all is Q36; tagging them only means their values show if Innovo keeps them in the box.

## Other categories

Construction Equipment, Car, Tower Crane, Bus and Truck (Q51) have no parameter list yet and are not energy equipment: nothing proposed. Their asset-type category is not `energy`, so the energy box never reads them anyway.

## What the box will not show

- **No totals.** No sum of DG load, no site energy, no mains-to-solar ratio: DATOMS gives none per project (Q3), and R-25 says the ratio is shown only if DATOMS provides it. If DATOMS later sends site totals as `site_metric` records they appear in `siteMetrics` as reported.
- **No derived status.** "DG running" comes from the DATOMS status through `status_map`, not from `watt` or `rnhr`.

## What Ahmed is asked to confirm

1. The keys above per category (add or remove any).
2. Whether fuel tanks and DG fuel values belong in the energy box (Q36).
3. That the tag value is `energy` and the setting `display.energy_parameter_category` is `"energy"`.
4. That a migration (or a `db/seeds` file, since this is source-data configuration, `docs/06` section 8 item 5) is the place to apply it.
