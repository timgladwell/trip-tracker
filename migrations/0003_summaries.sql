-- Small summaries of `points`, so GET /state reads a bounded number of rows (#31).
-- Both are derived from `points` and rebuilt from scratch by recompute (rebuildSummaries).
-- Ingest extends them for in-order points; a late point sets recompute_needed instead.

-- One row per run of consecutive identical public cells, in fix_ts order
CREATE TABLE trail_cells (
  id       INTEGER PRIMARY KEY,
  first_ts INTEGER NOT NULL,  -- fix_ts of the run's first point
  last_ts  INTEGER NOT NULL,  -- fix_ts of the run's latest point
  cell_lat REAL    NOT NULL,
  cell_lon REAL    NOT NULL
);
CREATE INDEX trail_cells_first_ts ON trail_cells(first_ts);

-- First fix_ts at which each region was seen
CREATE TABLE region_visits (
  region   TEXT PRIMARY KEY,
  first_ts INTEGER NOT NULL
);
