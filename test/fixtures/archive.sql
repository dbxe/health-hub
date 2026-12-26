-- Populated data for 0001_initial.sql, after init with an empty vocabulary.
BEGIN;
INSERT INTO source (id, key, name, kind) VALUES (7100, 'fixture-source', 'Synthetic archive source', 'adapter');

INSERT INTO metric (id, key, name, description, category, unit, value_type, daily_reducer)
VALUES
  (7101, 'fixture_analyte', 'Synthetic analyte', 'Archive test value', 'lab', 'mg', 'number', 'last'),
  (7102, 'fixture_fibre', 'Synthetic fibre', 'Archive test nutrient', 'nutrient', 'g', 'number', 'sum'),
  (7103, 'fixture_mineral', 'Synthetic mineral', 'Archive test nutrient', 'nutrient', 'mg', 'number', 'sum');

-- A corrected result, with its former measured value preserved in the change log.
INSERT INTO observation (id, metric_id, value_num, qualifier, reported_value, reported_unit, basis,
    start_utc, start_offset_min, tz_assumed, time_precision, day, source_id, created_at, updated_at, updated_by)
VALUES (7110, 7101, 7, '<', '<7', 'mg', 'lab', '2001-03-02T10:00:00.000Z', 0, 0, 'exact', '2001-03-02',
    (SELECT id FROM source WHERE key = 'assistant'), '2001-03-02T11:00:00.000Z', '2001-03-03T11:00:00.000Z',
    (SELECT id FROM source WHERE key = 'assistant'));

WITH corrected(snapshot) AS (
  SELECT json_object('id', id, 'metric_id', metric_id, 'value_num', value_num, 'qualifier', qualifier,
    'reported_value', reported_value, 'reported_unit', reported_unit, 'basis', basis, 'start_utc', start_utc,
    'day', day, 'source_id', source_id, 'updated_by', updated_by, 'created_at', created_at, 'updated_at', updated_at)
  FROM observation WHERE id = 7110
)
INSERT INTO change_log (at, source_id, tbl, row_id, op, before, after)
SELECT '2001-03-03T11:00:00.000Z', (SELECT id FROM source WHERE key = 'assistant'), 'observation', 7110, 'update',
    json_set(snapshot, '$.value_num', 5, '$.reported_value', '<5', '$.updated_at', '2001-03-02T11:00:00.000Z'), snapshot
FROM corrected;

-- The adapter's deleted result retains its identity and content.
INSERT INTO observation (id, metric_id, value_num, basis, start_utc, start_offset_min, tz_assumed, time_precision,
    day, source_id, source_key, content_hash, created_at, updated_at, updated_by, deleted_at, deletion_id)
VALUES (7111, 7101, 30, 'imported', '2001-03-02T09:00:00.000Z', 0, 0, 'exact', '2001-03-02', 7100, 'fixture-deleted',
    '{"at":"2001-03-02T09:00:00Z","basis":"imported","metric":"fixture_analyte","source_key":"fixture-deleted","unit":"mg","value":30}',
    '2001-03-02T09:00:00.000Z', '2001-03-03T09:00:00.000Z', (SELECT id FROM source WHERE key = 'assistant'),
    '2001-03-03T09:00:00.000Z', 'fixture-deletion');

-- The current food has 18 g, but the prior intake froze 2 g labelled and 1 g estimated.
INSERT INTO food (id, kind, name, name_key, per_amount, per_unit, source_id, basis, created_at, updated_at, updated_by)
VALUES (7120, 'item', 'Edited fixture food', 'edited fixture food', 100, 'g',
    (SELECT id FROM source WHERE key = 'assistant'), 'label', '2001-03-02T08:00:00.000Z', '2001-03-03T09:00:00.000Z',
    (SELECT id FROM source WHERE key = 'assistant'));
INSERT INTO food_nutrient (food_id, metric_id, amount, basis, reported_value, reported_unit)
VALUES (7120, 7102, 18, 'label', '18', 'g');
INSERT INTO event (id, kind_id, start_utc, start_offset_min, tz_assumed, time_precision, day, attributes, source_id, basis)
VALUES (7130, (SELECT id FROM event_kind WHERE key = 'meal'), '2001-03-02T12:00:00.000Z', 0, 0, 'exact', '2001-03-02',
    '{"slot":"lunch"}', (SELECT id FROM source WHERE key = 'assistant'), 'self_report');
INSERT INTO intake (id, meal_event_id, food_id, food_name, amount, unit, grams, source_id, basis)
VALUES
  (7140, 7130, 7120, 'Original fixture food', 100, 'g', 100, (SELECT id FROM source WHERE key = 'assistant'), 'label'),
  (7141, 7130, NULL, 'Synthetic food with no fibre value', NULL, NULL, NULL,
    (SELECT id FROM source WHERE key = 'assistant'), 'estimate');
INSERT INTO intake_nutrient (intake_id, metric_id, basis, amount)
VALUES (7140, 7102, 'label', 2), (7140, 7102, 'estimate', 1);

-- A standing item changes at the start of March 3. Only the earlier meal has a known mineral amount.
INSERT INTO context_item (id, kind, body, valid_from, valid_to, source_id)
VALUES
  (7150, 'supplement', '{"name":"Synthetic mineral capsule","amount":1,"unit":"capsule","basis":"label","nutrients":{"fixture_mineral":{"value":8,"unit":"mg","basis":"label","reported_value":"8","reported_unit":"mg"}}}',
    '2001-03-01', '2001-03-03', (SELECT id FROM source WHERE key = 'assistant')),
  (7151, 'supplement', '{"name":"Synthetic mineral capsule","amount":2,"unit":"capsule","basis":"label","nutrients":{"fixture_mineral":{"value":16,"unit":"mg","basis":"label","reported_value":"16","reported_unit":"mg"}}}',
    '2001-03-03', NULL, (SELECT id FROM source WHERE key = 'assistant'));
INSERT INTO intake_nutrient (intake_id, metric_id, basis, amount) VALUES (7140, 7103, 'estimate', 4);
INSERT INTO event (id, kind_id, start_utc, start_offset_min, tz_assumed, time_precision, day, attributes, source_id, basis)
VALUES (7131, (SELECT id FROM event_kind WHERE key = 'meal'), '2001-03-04T12:00:00.000Z', 0, 0, 'exact', '2001-03-04',
    '{"slot":"lunch"}', (SELECT id FROM source WHERE key = 'assistant'), 'self_report');
INSERT INTO intake (id, meal_event_id, food_name, source_id, basis)
VALUES (7142, 7131, 'Synthetic food with no mineral value', (SELECT id FROM source WHERE key = 'assistant'), 'estimate');
COMMIT;
