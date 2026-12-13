import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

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
});

describe("paused tracker normalization", () => {
  it("stops paused directory rows, clears their live selection, and leaves other rows unchanged", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schema);
      db.exec(`INSERT INTO IndividualTrackers (TrackerId, UserId, Gamertag, Xuid, Status, IsLive, UpdatedAt)
          VALUES ('paused', 'user-1', 'One', 'xuid-1', 'paused', 1, 123),
                 ('active', 'user-2', 'Two', 'xuid-2', 'active', 1, 123),
                 ('stopped', 'user-3', 'Three', 'xuid-3', 'stopped', 0, 123)`);
      const migration = readFileSync(
        new URL("../../../scripts/normalize-paused-trackers.sql", import.meta.url),
        "utf8",
      );

      db.exec(migration);
      const rows = db
        .prepare("SELECT TrackerId, Gamertag, Status, IsLive, UpdatedAt FROM IndividualTrackers ORDER BY TrackerId")
        .all();
      expect(rows.map(({ TrackerId, Gamertag, Status, IsLive }) => ({ TrackerId, Gamertag, Status, IsLive }))).toEqual([
        { TrackerId: "active", Gamertag: "Two", Status: "active", IsLive: 1 },
        { TrackerId: "paused", Gamertag: "One", Status: "stopped", IsLive: 0 },
        { TrackerId: "stopped", Gamertag: "Three", Status: "stopped", IsLive: 0 },
      ]);
      expect(rows[0]?.["UpdatedAt"]).toBe(123);
      expect(rows[1]?.["UpdatedAt"]).not.toBe(123);
      expect(rows[2]?.["UpdatedAt"]).toBe(123);
      db.exec(migration);
      expect(
        db
          .prepare("SELECT TrackerId, Gamertag, Status, IsLive, UpdatedAt FROM IndividualTrackers ORDER BY TrackerId")
          .all(),
      ).toEqual(rows);
    } finally {
      db.close();
    }
  });
});
