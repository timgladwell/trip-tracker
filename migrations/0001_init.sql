-- Private history at the 1 km grid; never served, deleted at teardown
CREATE TABLE fine_points (
  id        INTEGER PRIMARY KEY,
  fix_ts    INTEGER NOT NULL,  -- epoch seconds, from the phone
  fine_lat  REAL    NOT NULL,  -- 1 km grid-cell centre
  fine_lon  REAL    NOT NULL,
  motion    TEXT               -- e.g. 'driving', 'stationary'
);

-- Public once older than the delay; all but the cell are derived
CREATE TABLE points (
  id            INTEGER PRIMARY KEY REFERENCES fine_points(id),
  fix_ts        INTEGER NOT NULL,
  cell_lat      REAL    NOT NULL,  -- 11 km public grid-cell centre
  cell_lon      REAL    NOT NULL,
  driven_m      REAL,              -- derived; rewritten by recompute
  route_version INTEGER,
  region        TEXT,
  route_m       REAL,              -- NULL when off-route
  remain_m      REAL
);
CREATE INDEX points_ts ON points(fix_ts);

-- Trip data, loaded from the private trip-data repo; versioned
CREATE TABLE route_versions (version INTEGER PRIMARY KEY, loaded_at INTEGER, active INTEGER);
CREATE TABLE route_legs (version INTEGER, seq INTEGER, leg_id TEXT, geojson TEXT, length_m REAL);
CREATE TABLE stops   (version INTEGER, seq INTEGER, region_id TEXT, route_m REAL);
CREATE TABLE regions (version INTEGER, id TEXT, name TEXT, kind TEXT,  -- 'stop' | 'place'
                      south REAL, west REAL, north REAL, east REAL);

-- Private running state, never served
CREATE TABLE state (
  key   TEXT PRIMARY KEY,  -- 'odometer_m', 'last_counted', 'route_cursor_m', 'visited'
  value TEXT NOT NULL      -- JSON
);
