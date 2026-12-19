-- Day-trip destinations a leg passes through (#107): a JSON array of region ids in order,
-- e.g. '["newmarket"]'. NULL means none, which is every leg of a route version loaded before
-- this column existed, so old versions keep working unchanged.
ALTER TABLE route_legs ADD COLUMN via TEXT;
