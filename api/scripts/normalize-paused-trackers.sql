-- Run once during the inactive-individual-tracker deployment window, before
-- removing paused status from tracker contracts. This script is not applied
-- automatically by deployment.
UPDATE IndividualTrackers
SET Status = 'stopped', IsLive = 0, UpdatedAt = unixepoch()
WHERE Status = 'paused';
