-- One fix per second is plenty; a re-sent Overland batch must not duplicate rows
CREATE UNIQUE INDEX fine_points_fix_ts ON fine_points(fix_ts);
