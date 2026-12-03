-- Apply explicitly to each existing database before deploying any null-score writers.
-- Execute all four statements together as one transactional D1 batch (DB.batch);
-- do not execute them individually or add BEGIN/COMMIT, which D1 does not accept.
-- Back up the database first and verify the batch succeeded before deploying writers.
-- This also works on fresh or already-upgraded databases and preserves nulls on rerun.
-- SQLite appends the replacement column, so consumers must not depend on column order.
-- Existing string writers remain compatible with the upgraded schema.
-- Before rolling back to code that requires scores, resolve any null scores; reverting
-- code or schema.sql alone does not restore the old NOT NULL constraint.
ALTER TABLE LeaderboardSeries ADD COLUMN NullableSeriesScore TEXT;
UPDATE LeaderboardSeries SET NullableSeriesScore = SeriesScore;
ALTER TABLE LeaderboardSeries DROP COLUMN SeriesScore;
ALTER TABLE LeaderboardSeries RENAME COLUMN NullableSeriesScore TO SeriesScore;
