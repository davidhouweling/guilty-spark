CREATE TABLE IF NOT EXISTS IndividualTrackerSelectionFence (
    UserId TEXT PRIMARY KEY NOT NULL,
    Generation INTEGER NOT NULL CHECK (Generation > 0),
    Pending INTEGER NOT NULL CHECK (Pending IN (0, 1))
);

CREATE TABLE IF NOT EXISTS IndividualTrackerLifetimes (
    TrackerId TEXT PRIMARY KEY NOT NULL,
    Token TEXT NOT NULL,
    FOREIGN KEY (TrackerId) REFERENCES IndividualTrackers(TrackerId) ON DELETE CASCADE
);
