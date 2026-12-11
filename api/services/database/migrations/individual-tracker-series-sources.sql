CREATE UNIQUE INDEX IF NOT EXISTS UqIndividualTrackersIdUser
    ON IndividualTrackers (TrackerId, UserId);

CREATE TABLE IF NOT EXISTS IndividualTrackerSeriesSources (
    TrackerId TEXT PRIMARY KEY NOT NULL,
    UserId TEXT NOT NULL,
    GuildId TEXT NOT NULL,
    QueueNumber INTEGER NOT NULL CHECK (QueueNumber >= 0),
    UNIQUE (UserId, GuildId, QueueNumber),
    FOREIGN KEY (TrackerId, UserId) REFERENCES IndividualTrackers (TrackerId, UserId) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS IdxIndividualTrackerSeriesSourcesQueue
    ON IndividualTrackerSeriesSources (GuildId, QueueNumber);
