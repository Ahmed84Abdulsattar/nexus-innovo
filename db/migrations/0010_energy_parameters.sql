-- energy_parameters (S4-03, Q60, Q36; approved by Ahmed 2026-11-27, docs/proposals/energy-parameters.md).
--   * telemetry.parameter.category = 'energy' for exactly the approved (DATOMS category, key) pairs:
--     DG Set 15, AC Sub-Meter 7, Solar Inverter 5, Fuel Tank 3. Category names are the DATOMS names exactly
--     as stored in core.asset.source_type_name. lat and long are never tagged (Q55).
--   * A pair that is not in the dictionary yet is INSERTED (display name and unit from the DATOMS parameter
--     list), an existing one only gets its category. This survives future discovery: the live poll inserts new
--     pairs with ON CONFLICT DO NOTHING and the nexus_worker role may update only data_type and last_seen_at
--     of telemetry.parameter, so it can never overwrite the category; db/seeds/datoms-parameters.sql updates
--     only display_name and unit. A migration (and not a lookup table read by the poll) is the simpler option.
--   * core.setting display.energy_parameter_category = "energy": the category the energy box reads (not hard-coded).
--   * Fuel tanks (Q36 yes): the energy box selects assets by core.asset_type.category = 'energy', and the
--     fuel_tank type is already seeded in that category (0001), so no asset_type change is needed.
-- Data only. The down migration clears the category on these pairs where it is still 'energy' and removes the
-- setting; it never deletes parameter rows (rows are not deleted, CLAUDE.md rule 8).

-- Up Migration
INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category) VALUES
  ('datoms', 'DG Set', 'watt',              'Generator Total Active Power',  'kW',   'energy'),
  ('datoms', 'DG Set', 'apow',              'Generator Total Apparent Power','kVA',  'energy'),
  ('datoms', 'DG Set', 'load_percentage',   'Load Percentage',               '%',    'energy'),
  ('datoms', 'DG Set', 'enrg',              'Generator Active Energy',       'kWh',  'energy'),
  ('datoms', 'DG Set', 'calculated_energy', 'Energy Generation',             'kWh',  'energy'),
  ('datoms', 'DG Set', 'pf',                'Generator Avg Power Factor',    NULL,   'energy'),
  ('datoms', 'DG Set', 'hz',                'Generator Avg Frequency',       'Hz',   'energy'),
  ('datoms', 'DG Set', 'volt',              'Generator Avg L-N Voltage',     'V',    'energy'),
  ('datoms', 'DG Set', 'curr',              'Load Avg Current',              'A',    'energy'),
  ('datoms', 'DG Set', 'fuel',              'Fuel Level',                    '%',    'energy'),
  ('datoms', 'DG Set', 'fuel_rate',         'Fuel Rate',                     'L/h',  'energy'),
  ('datoms', 'DG Set', 'fuel_consumption',  'Fuel Consumption',              'L',    'energy'),
  ('datoms', 'DG Set', 'rnhr',              'Run Hour',                      'Hr',   'energy'),
  ('datoms', 'DG Set', 'mt_power',          'Mains Total Active Power',      'kW',   'energy'),
  ('datoms', 'DG Set', 'mt_energy',         'Mains Active Energy',           'kWh',  'energy'),
  ('datoms', 'AC Sub-Meter', 'mt_power',    'Total Active Power',            'kW',   'energy'),
  ('datoms', 'AC Sub-Meter', 'mt_energy',   'Active Energy',                 'kWh',  'energy'),
  ('datoms', 'AC Sub-Meter', 'ma_power',    'Total Apparent Power',          'kVA',  'energy'),
  ('datoms', 'AC Sub-Meter', 'mt_pf',       'Avg Power Factor',              NULL,   'energy'),
  ('datoms', 'AC Sub-Meter', 'mfreq',       'Avg Frequency',                 'Hz',   'energy'),
  ('datoms', 'AC Sub-Meter', 'mvol',        'Avg L-N Voltage',               'V',    'energy'),
  ('datoms', 'AC Sub-Meter', 'mcurr',       'Average Phase Current',         'A',    'energy'),
  ('datoms', 'Solar Inverter', 'inv_power',           'Inverter Total Power',        'kW',  'energy'),
  ('datoms', 'Solar Inverter', 'sol_enrg',            'Solar Generation',            'kWh', 'energy'),
  ('datoms', 'Solar Inverter', 'calculated_sol_enrg', 'Solar Energy',                'kWh', 'energy'),
  ('datoms', 'Solar Inverter', 'freq',                'Inverter Frequency',          'Hz',  'energy'),
  ('datoms', 'Solar Inverter', 'mt_pf',               'AC Average Power Factor',     NULL,  'energy'),
  ('datoms', 'Fuel Tank', 'fuel',             'Fuel Level',                    '%',    'energy'),
  ('datoms', 'Fuel Tank', 'fuel_litre',       'Fuel (Litre)',                  'L',    'energy'),
  ('datoms', 'Fuel Tank', 'fuel_consumption', 'Fuel Consumption (Dispensed)',  'L',    'energy')
ON CONFLICT ON CONSTRAINT parameter_source_type_key_uq DO UPDATE SET category = 'energy';

INSERT INTO core.setting (key, value, description) VALUES
  ('display.energy_parameter_category', '"energy"', 'telemetry.parameter.category value (a string or a list of strings) whose parameters the energy box returns (docs/10, Q60). Tagged by migration 0010 from docs/proposals/energy-parameters.md.')
ON CONFLICT (key) DO NOTHING;

-- Down Migration
DELETE FROM core.setting WHERE key = 'display.energy_parameter_category';
UPDATE telemetry.parameter p
SET category = NULL
FROM (VALUES
  ('DG Set', 'watt'), ('DG Set', 'apow'), ('DG Set', 'load_percentage'), ('DG Set', 'enrg'),
  ('DG Set', 'calculated_energy'), ('DG Set', 'pf'), ('DG Set', 'hz'), ('DG Set', 'volt'),
  ('DG Set', 'curr'), ('DG Set', 'fuel'), ('DG Set', 'fuel_rate'), ('DG Set', 'fuel_consumption'),
  ('DG Set', 'rnhr'), ('DG Set', 'mt_power'), ('DG Set', 'mt_energy'),
  ('AC Sub-Meter', 'mt_power'), ('AC Sub-Meter', 'mt_energy'), ('AC Sub-Meter', 'ma_power'),
  ('AC Sub-Meter', 'mt_pf'), ('AC Sub-Meter', 'mfreq'), ('AC Sub-Meter', 'mvol'), ('AC Sub-Meter', 'mcurr'),
  ('Solar Inverter', 'inv_power'), ('Solar Inverter', 'sol_enrg'), ('Solar Inverter', 'calculated_sol_enrg'),
  ('Solar Inverter', 'freq'), ('Solar Inverter', 'mt_pf'),
  ('Fuel Tank', 'fuel'), ('Fuel Tank', 'fuel_litre'), ('Fuel Tank', 'fuel_consumption')
) AS x(t, k)
WHERE p.source_system = 'datoms' AND p.source_type_name = x.t AND p.key = x.k AND p.category = 'energy';
