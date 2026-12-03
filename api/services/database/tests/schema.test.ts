import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const upgrade = readFileSync(
  new URL("../../../scripts/nullable-leaderboard-series-score.sql", import.meta.url),
  "utf8",
);

function createDatabase(legacy: boolean): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  if (legacy) {
    const oldSchema = schema.replace("SeriesScore TEXT,", "SeriesScore TEXT NOT NULL,");
    if (oldSchema === schema) {
      throw new Error("Cannot construct the legacy schema");
    }
    db.exec(oldSchema);
  } else {
    db.exec(schema);
  }
  return db;
}

function applyUpgrade(db: DatabaseSync): void {
  db.exec("BEGIN");
  try {
    db.exec(upgrade);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function insertNullScore(db: DatabaseSync): void {
  db.exec(`INSERT INTO LeaderboardSeries
    (GuildId, QueueNumber, QueueChannelId, CompletedAt, WinnerTeamIndex, SeriesScore)
    VALUES ('guild', 2, 'queue', 200, 1, NULL)`);
}

describe("leaderboard series score schema", () => {
  it("allows an unavailable score on a fresh database", () => {
    const db = createDatabase(false);
    try {
      insertNullScore(db);
      expect(db.prepare("SELECT SeriesScore FROM LeaderboardSeries").get()).toEqual({ SeriesScore: null });
    } finally {
      db.close();
    }
  });

  it("upgrades existing data and preserves it and foreign keys across reruns", () => {
    expect.assertions(19);
    const db = createDatabase(true);
    try {
      db.exec(`
        INSERT INTO LeaderboardSeries VALUES
          ('guild', 1, 'queue', 'results', 100, 150, 0, '3:1', 'neatqueue', 160, 170);
        INSERT INTO LeaderboardSeriesPlayers
          (GuildId, QueueNumber, QueueChannelId, XboxXuid, GamertagSnapshot, TeamId, GamesPlayedCount, SeriesWon)
          VALUES ('guild', 1, 'queue', 'player', 'Player', 0, 1, 1);
        INSERT INTO LeaderboardGames
          (MatchId, GuildId, QueueNumber, QueueChannelId, GameIndexInSeries, GameVariantCategory,
           ModeName, MapName, Team0Score, Team1Score, StartedAt, EndedAt)
          VALUES ('match', 'guild', 1, 'queue', 1, 0, 'Mode', 'Map', 50, 40, 100, 150);
        INSERT INTO LeaderboardGamePlayers
          (MatchId, GuildId, QueueNumber, QueueChannelId, XboxXuid, GamertagSnapshot, TeamId,
           PresentAtBeginning, PersonalScore, Kills, Deaths, Assists, HeadshotKills, Kda, Accuracy,
           ShotsHit, ShotsFired, DamageDealt, DamageTaken, DamageRatio, AvgLifeSeconds, AvgDamagePerLife)
          VALUES ('match', 'guild', 1, 'queue', 'player', 'Player', 0, 1, 100, 10, 5, 2, 4,
                  6.0, 0.5, 20, 40, 1000, 500, 2.0, 30, 200);
      `);
      expect(() => {
        insertNullScore(db);
      }).toThrow();
      const tables = ["LeaderboardSeries", "LeaderboardSeriesPlayers", "LeaderboardGames", "LeaderboardGamePlayers"];
      const rows = tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all());
      const indexes = db
        .prepare(
          "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'LeaderboardSeries' ORDER BY name",
        )
        .all();
      const foreignKeys = tables.slice(1).map((table) => db.prepare(`PRAGMA foreign_key_list(${table})`).all());

      applyUpgrade(db);
      for (const [index, table] of tables.entries()) {
        expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(rows[index]);
      }
      expect(
        db
          .prepare(
            "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'LeaderboardSeries' ORDER BY name",
          )
          .all(),
      ).toEqual(indexes);
      expect(tables.slice(1).map((table) => db.prepare(`PRAGMA foreign_key_list(${table})`).all())).toEqual(
        foreignKeys,
      );
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(() => {
        db.exec(
          "INSERT INTO LeaderboardSeriesPlayers (GuildId, QueueNumber, QueueChannelId, XboxXuid, GamertagSnapshot, TeamId, SeriesWon) VALUES ('missing', 1, 'queue', 'player', 'Player', 0, 1)",
        );
      }).toThrow();

      insertNullScore(db);
      applyUpgrade(db);
      expect(db.prepare("SELECT QueueNumber, SeriesScore FROM LeaderboardSeries ORDER BY QueueNumber").all()).toEqual([
        { QueueNumber: 1, SeriesScore: "3:1" },
        { QueueNumber: 2, SeriesScore: null },
      ]);
      for (const [index, table] of tables.slice(1).entries()) {
        expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(rows[index + 1]);
      }
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(() => {
        db.exec("UPDATE LeaderboardSeries SET Source = 'invalid' WHERE QueueNumber = 1");
      }).toThrow();
      expect(() => {
        db.exec("UPDATE LeaderboardSeries SET QueueNumber = 1 WHERE QueueNumber = 2");
      }).toThrow();
      db.exec("DELETE FROM LeaderboardSeries WHERE GuildId = 'guild' AND QueueNumber = 1");
      for (const table of tables.slice(1)) {
        expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
      }
    } finally {
      db.close();
    }
  });

  it("rolls back the whole upgrade if a schema dependency prevents dropping the old column", () => {
    const db = createDatabase(true);
    try {
      db.exec("CREATE INDEX ScoreDependency ON LeaderboardSeries (SeriesScore)");
      expect(() => {
        applyUpgrade(db);
      }).toThrow();
      expect(() => {
        insertNullScore(db);
      }).toThrow();
      db.exec("DROP INDEX ScoreDependency");
      applyUpgrade(db);
      insertNullScore(db);
    } finally {
      db.close();
    }
  });
});
