CREATE TABLE schema_migration (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE source (
  id INTEGER PRIMARY KEY,
  key TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('assistant', 'adapter', 'cli'))
) STRICT;

CREATE TABLE import_run (
  id INTEGER PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES source,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  dry_run INTEGER NOT NULL,
  error TEXT
) STRICT;

CREATE TABLE import_run_day (
  run_id INTEGER NOT NULL REFERENCES import_run,
  record_type TEXT NOT NULL,
  day TEXT,
  stored INTEGER,
  changed INTEGER,
  unchanged INTEGER,
  removed INTEGER,
  skipped_deleted INTEGER,
  conflicts INTEGER,
  refused INTEGER
) STRICT;

CREATE TABLE request_key (
  key TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE metric (
  id INTEGER PRIMARY KEY,
  key TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  unit TEXT NOT NULL,
  value_type TEXT NOT NULL,
  daily_reducer TEXT NOT NULL,
  display_unit TEXT,
  codes TEXT,
  created_at TEXT,
  updated_at TEXT
) STRICT;

CREATE TABLE metric_conversion (
  metric_id INTEGER NOT NULL REFERENCES metric,
  unit TEXT NOT NULL,
  factor REAL NOT NULL CHECK (factor > 0),
  offset REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (metric_id, unit)
) STRICT;

CREATE TABLE event_kind (
  id INTEGER PRIMARY KEY,
  key TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL
) STRICT;

CREATE TABLE alias (
  vocab TEXT NOT NULL,
  alias TEXT NOT NULL,
  alias_key TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  input_factor REAL,
  PRIMARY KEY (vocab, alias_key)
) STRICT;

CREATE TABLE meal_slot (
  key TEXT PRIMARY KEY,
  nominal_local_time TEXT NOT NULL
) STRICT;

CREATE TABLE event (
  id INTEGER PRIMARY KEY,
  kind_id INTEGER NOT NULL REFERENCES event_kind,
  start_utc TEXT NOT NULL,
  end_utc TEXT,
  start_offset_min INTEGER NOT NULL,
  end_offset_min INTEGER,
  tz_assumed INTEGER NOT NULL,
  time_precision TEXT NOT NULL,
  day TEXT NOT NULL,
  attributes TEXT,
  source_id INTEGER NOT NULL REFERENCES source,
  source_key TEXT,
  content_hash TEXT,
  import_run_id INTEGER REFERENCES import_run,
  basis TEXT NOT NULL,
  note TEXT,
  created_at TEXT,
  updated_at TEXT,
  updated_by INTEGER REFERENCES source,
  deleted_at TEXT,
  deletion_id TEXT,
  UNIQUE (source_id, source_key)
) STRICT;

CREATE TABLE observation (
  id INTEGER PRIMARY KEY,
  metric_id INTEGER NOT NULL REFERENCES metric,
  event_id INTEGER REFERENCES event,
  value_num REAL,
  value_text TEXT,
  qualifier TEXT CHECK (qualifier IN ('<', '<=', '>', '>=')),
  reported_value TEXT,
  reported_unit TEXT,
  reported_name TEXT,
  ref_low REAL,
  ref_high REAL,
  ref_text TEXT,
  flag TEXT,
  start_utc TEXT,
  end_utc TEXT,
  start_offset_min INTEGER,
  end_offset_min INTEGER,
  tz_assumed INTEGER,
  time_precision TEXT,
  day TEXT,
  source_id INTEGER NOT NULL REFERENCES source,
  source_key TEXT,
  content_hash TEXT,
  import_run_id INTEGER REFERENCES import_run,
  basis TEXT NOT NULL,
  note TEXT,
  created_at TEXT,
  updated_at TEXT,
  updated_by INTEGER REFERENCES source,
  deleted_at TEXT,
  deletion_id TEXT,
  UNIQUE (source_id, source_key),
  CHECK ((event_id IS NULL) = (day IS NOT NULL)),
  CHECK (event_id IS NULL OR (start_utc IS NULL AND end_utc IS NULL
    AND start_offset_min IS NULL AND end_offset_min IS NULL
    AND tz_assumed IS NULL AND time_precision IS NULL))
) STRICT;

CREATE TABLE food (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('item', 'recipe')),
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  brand TEXT,
  per_amount REAL,
  per_unit TEXT CHECK (per_unit IN ('g', 'ml', 'serving')),
  yield_grams REAL,
  yield_servings REAL,
  source_id INTEGER NOT NULL REFERENCES source,
  source_key TEXT,
  content_hash TEXT,
  import_run_id INTEGER REFERENCES import_run,
  basis TEXT NOT NULL,
  note TEXT,
  created_at TEXT,
  updated_at TEXT,
  updated_by INTEGER REFERENCES source,
  archived_at TEXT,
  UNIQUE (source_id, source_key),
  CHECK ((kind = 'item') = (per_unit IS NOT NULL)),
  CHECK (kind = 'item' OR yield_grams IS NOT NULL OR yield_servings IS NOT NULL)
) STRICT;

CREATE TABLE food_alias (
  food_id INTEGER NOT NULL REFERENCES food,
  alias TEXT NOT NULL,
  alias_key TEXT NOT NULL
) STRICT;

CREATE TABLE food_nutrient (
  food_id INTEGER NOT NULL REFERENCES food,
  metric_id INTEGER NOT NULL REFERENCES metric,
  amount REAL NOT NULL,
  basis TEXT NOT NULL,
  reported_value TEXT,
  reported_unit TEXT,
  PRIMARY KEY (food_id, metric_id)
) STRICT;

CREATE TABLE food_serving (
  food_id INTEGER NOT NULL REFERENCES food,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  amount REAL NOT NULL,
  PRIMARY KEY (food_id, name_key)
) STRICT;

CREATE TABLE recipe_ingredient (
  recipe_id INTEGER NOT NULL REFERENCES food,
  position INTEGER NOT NULL,
  food_id INTEGER NOT NULL REFERENCES food,
  amount REAL NOT NULL,
  unit TEXT NOT NULL,
  PRIMARY KEY (recipe_id, position)
) STRICT;

CREATE TABLE intake (
  id INTEGER PRIMARY KEY,
  meal_event_id INTEGER NOT NULL REFERENCES event,
  food_id INTEGER REFERENCES food,
  food_name TEXT NOT NULL,
  amount REAL,
  unit TEXT,
  grams REAL,
  source_id INTEGER NOT NULL REFERENCES source,
  source_key TEXT,
  content_hash TEXT,
  import_run_id INTEGER REFERENCES import_run,
  basis TEXT NOT NULL,
  note TEXT,
  created_at TEXT,
  updated_at TEXT,
  updated_by INTEGER REFERENCES source,
  deleted_at TEXT,
  deletion_id TEXT,
  UNIQUE (source_id, source_key)
) STRICT;

CREATE TABLE intake_nutrient (
  intake_id INTEGER NOT NULL REFERENCES intake,
  metric_id INTEGER NOT NULL REFERENCES metric,
  basis TEXT NOT NULL,
  amount REAL NOT NULL,
  PRIMARY KEY (intake_id, metric_id, basis)
) STRICT;

CREATE TABLE intake_nutrient_gap (
  intake_id INTEGER NOT NULL REFERENCES intake,
  metric_id INTEGER NOT NULL REFERENCES metric,
  PRIMARY KEY (intake_id, metric_id)
) STRICT;

CREATE TABLE context_item (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  source_id INTEGER NOT NULL REFERENCES source,
  note TEXT,
  created_at TEXT,
  updated_at TEXT,
  updated_by INTEGER REFERENCES source,
  deleted_at TEXT,
  deletion_id TEXT
) STRICT;

CREATE TABLE change_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  source_id INTEGER NOT NULL REFERENCES source,
  request_key TEXT,
  tbl TEXT NOT NULL,
  row_id INTEGER NOT NULL,
  op TEXT NOT NULL,
  before TEXT,
  after TEXT
) STRICT;

CREATE VIEW live_event AS
SELECT id, kind_id, start_utc, end_utc, start_offset_min, end_offset_min, tz_assumed,
       time_precision, day, attributes, source_id, source_key, content_hash, import_run_id,
       basis, note, created_at, updated_at, updated_by, deleted_at, deletion_id
FROM event WHERE deleted_at IS NULL;

CREATE VIEW live_observation AS
SELECT o.id, o.metric_id, o.event_id, o.value_num, o.value_text, o.qualifier,
       o.reported_value, o.reported_unit, o.reported_name, o.ref_low, o.ref_high, o.ref_text, o.flag,
       CASE WHEN o.event_id IS NULL THEN o.start_utc ELSE e.start_utc END AS start_utc,
       CASE WHEN o.event_id IS NULL THEN o.end_utc ELSE e.end_utc END AS end_utc,
       CASE WHEN o.event_id IS NULL THEN o.start_offset_min ELSE e.start_offset_min END AS start_offset_min,
       CASE WHEN o.event_id IS NULL THEN o.end_offset_min ELSE e.end_offset_min END AS end_offset_min,
       CASE WHEN o.event_id IS NULL THEN o.tz_assumed ELSE e.tz_assumed END AS tz_assumed,
       CASE WHEN o.event_id IS NULL THEN o.time_precision ELSE e.time_precision END AS time_precision,
       CASE WHEN o.event_id IS NULL THEN o.day ELSE e.day END AS day,
       o.source_id, o.source_key, o.content_hash, o.import_run_id, o.basis, o.note,
       o.created_at, o.updated_at, o.updated_by, o.deleted_at, o.deletion_id
FROM observation o LEFT JOIN live_event e ON e.id = o.event_id
WHERE o.deleted_at IS NULL AND (o.event_id IS NULL OR e.id IS NOT NULL);

CREATE VIEW live_intake AS
SELECT i.id, i.meal_event_id, i.food_id, i.food_name, i.amount, i.unit, i.grams,
       i.source_id, i.source_key, i.content_hash, i.import_run_id, i.basis, i.note,
       i.created_at, i.updated_at, i.updated_by, i.deleted_at, i.deletion_id, e.day
FROM intake i JOIN live_event e ON e.id = i.meal_event_id
WHERE i.deleted_at IS NULL;

CREATE INDEX event_day ON event(day) WHERE deleted_at IS NULL;
CREATE INDEX event_kind_day ON event(kind_id, day) WHERE deleted_at IS NULL;
CREATE INDEX observation_metric_day ON observation(metric_id, day) WHERE deleted_at IS NULL;
CREATE INDEX observation_event ON observation(event_id) WHERE deleted_at IS NULL;
CREATE INDEX intake_meal ON intake(meal_event_id) WHERE deleted_at IS NULL;
CREATE INDEX food_name ON food(name_key);
CREATE INDEX food_alias_name ON food_alias(alias_key);
