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
