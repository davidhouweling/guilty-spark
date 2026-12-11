import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const seriesSourcesMigration = readFileSync(
  new URL("../migrations/individual-tracker-series-sources.sql", import.meta.url),
  "utf8",
);

describe("leaderboard series score schema", () => {
  it("allows an unavailable score on a fresh database", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    try {
      db.exec(schema);
      db.exec(`INSERT INTO LeaderboardSeries
        (GuildId, QueueNumber, QueueChannelId, CompletedAt, WinnerTeamIndex, SeriesScore)
        VALUES ('guild', 2, 'queue', 200, 1, NULL)`);
      expect(db.prepare("SELECT SeriesScore FROM LeaderboardSeries").get()).toEqual({ SeriesScore: null });
    } finally {
      db.close();
    }
  });

  describe("individual tracker series source schema", () => {
    it.each(["fresh", "existing"])("enforces ownership and source uniqueness on a %s database", (databaseKind) => {
      const db = new DatabaseSync(":memory:");
      db.exec("PRAGMA foreign_keys = ON");
      try {
        if (databaseKind === "fresh") {
          db.exec(schema);
        } else {
          db.exec(`CREATE TABLE IndividualTrackers (
            TrackerId TEXT PRIMARY KEY NOT NULL,
            UserId TEXT NOT NULL,
            Gamertag TEXT NOT NULL,
            Xuid TEXT NOT NULL
          )`);
        }
        db.exec(seriesSourcesMigration);
        db.exec(seriesSourcesMigration);
        db.exec(`INSERT INTO IndividualTrackers (TrackerId, UserId, Gamertag, Xuid)
          VALUES ('t1', 'user-1', '', ''), ('t2', 'user-1', '', ''), ('t3', 'user-2', '', '')`);
        db.exec(`INSERT INTO IndividualTrackerSeriesSources (TrackerId, UserId, GuildId, QueueNumber)
          VALUES ('t1', 'user-1', 'guild', 123), ('t3', 'user-2', 'guild', 123)`);

        expect(() => {
          db.exec(`INSERT INTO IndividualTrackerSeriesSources (TrackerId, UserId, GuildId, QueueNumber)
            VALUES ('t2', 'user-1', 'guild', 123)`);
        }).toThrow();
        expect(() => {
          db.exec(`INSERT INTO IndividualTrackerSeriesSources (TrackerId, UserId, GuildId, QueueNumber)
            VALUES ('t2', 'user-2', 'guild', 124)`);
        }).toThrow();

        db.exec("DELETE FROM IndividualTrackers WHERE TrackerId = 't1'");
        expect(db.prepare("SELECT TrackerId FROM IndividualTrackerSeriesSources ORDER BY TrackerId").all()).toEqual([
          { TrackerId: "t3" },
        ]);
      } finally {
        db.close();
      }
    });
  });
});
