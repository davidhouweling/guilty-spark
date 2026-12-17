import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { aSqliteD1Fake } from "../fakes/sqlite-d1.fake";
import { applyTrackerSelectionFence } from "../tracker-selection-fence";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const migration = readFileSync(new URL("../migrations/0001_tracker_selection_fencing.sql", import.meta.url), "utf8");

function setup(): ReturnType<typeof aSqliteD1Fake> {
  const harness = aSqliteD1Fake();
  harness.sqlite.exec(schema);
  harness.sqlite.exec(`
    INSERT INTO IndividualTrackers (TrackerId, UserId, Gamertag, Xuid, Status, IsLive)
    VALUES ('a', 'user-1', 'A', 'a', 'active', 1),
           ('b', 'user-1', 'B', 'b', 'active', 0),
           ('c', 'user-2', 'C', 'c', 'active', 1);
    INSERT INTO IndividualTrackerLifetimes (TrackerId, Token)
    VALUES ('a', 'a-1'), ('b', 'b-1'), ('c', 'c-1');
  `);
  return harness;
}

describe("tracker selection fencing", () => {
  it("applies newer generations and ignores delayed or duplicate writes, including different payloads", async () => {
    const { db, sqlite } = setup();
    try {
      await expect(applyTrackerSelectionFence(db, "user-1", 2, { trackerId: "b", lifetimeToken: "b-1" })).resolves.toBe(
        "applied",
      );
      await expect(applyTrackerSelectionFence(db, "user-1", 1, { trackerId: "a", lifetimeToken: "a-1" })).resolves.toBe(
        "superseded",
      );
      await expect(applyTrackerSelectionFence(db, "user-1", 2, { trackerId: "a", lifetimeToken: "a-1" })).resolves.toBe(
        "superseded",
      );
      expect(
        sqlite.prepare("SELECT TrackerId FROM IndividualTrackers WHERE UserId = ? AND IsLive = 1").get("user-1"),
      ).toEqual({ TrackerId: "b" });
      expect(
        sqlite
          .prepare("SELECT Generation, Pending FROM IndividualTrackerSelectionFence WHERE UserId = ?")
          .get("user-1"),
      ).toEqual({ Generation: 2, Pending: 0 });
      await expect(applyTrackerSelectionFence(db, "user-1", 3, null)).resolves.toBe("applied");
      expect(
        sqlite.prepare("SELECT TrackerId FROM IndividualTrackers WHERE UserId = ? AND IsLive = 1").get("user-1"),
      ).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it("isolates owners and consumes an ineligible generation without clearing the previous player", async () => {
    const { db, sqlite } = setup();
    try {
      await expect(applyTrackerSelectionFence(db, "user-1", 1, { trackerId: "c", lifetimeToken: "c-1" })).resolves.toBe(
        "ineligible",
      );
      await expect(applyTrackerSelectionFence(db, "user-1", 1, { trackerId: "b", lifetimeToken: "b-1" })).resolves.toBe(
        "superseded",
      );
      await expect(applyTrackerSelectionFence(db, "user-2", 1, null)).resolves.toBe("applied");
      expect(
        sqlite.prepare("SELECT TrackerId FROM IndividualTrackers WHERE UserId = ? AND IsLive = 1").get("user-1"),
      ).toEqual({ TrackerId: "a" });
      expect(
        sqlite.prepare("SELECT TrackerId FROM IndividualTrackers WHERE UserId = ? AND IsLive = 1").get("user-2"),
      ).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it("does not revive a stopped, deleted, or restarted lifetime", async () => {
    const { db, sqlite } = setup();
    try {
      sqlite.exec("UPDATE IndividualTrackers SET Status = 'stopped' WHERE TrackerId = 'b'");
      await expect(applyTrackerSelectionFence(db, "user-1", 1, { trackerId: "b", lifetimeToken: "b-1" })).resolves.toBe(
        "ineligible",
      );
      sqlite.exec(`
        UPDATE IndividualTrackers SET Status = 'active' WHERE TrackerId = 'b';
        UPDATE IndividualTrackerLifetimes SET Token = 'b-2' WHERE TrackerId = 'b';
      `);
      await expect(applyTrackerSelectionFence(db, "user-1", 2, { trackerId: "b", lifetimeToken: "b-1" })).resolves.toBe(
        "ineligible",
      );
      sqlite.exec("DELETE FROM IndividualTrackers WHERE TrackerId = 'b'");
      await expect(applyTrackerSelectionFence(db, "user-1", 3, { trackerId: "b", lifetimeToken: "b-2" })).resolves.toBe(
        "ineligible",
      );
      sqlite.exec(`
        INSERT INTO IndividualTrackers (TrackerId, UserId, Gamertag, Xuid, Status, IsLive)
        VALUES ('b', 'user-1', 'B', 'b', 'active', 0);
        INSERT INTO IndividualTrackerLifetimes (TrackerId, Token) VALUES ('b', 'b-3');
      `);
      await expect(applyTrackerSelectionFence(db, "user-1", 4, { trackerId: "b", lifetimeToken: "b-2" })).resolves.toBe(
        "ineligible",
      );
      expect(
        sqlite.prepare("SELECT TrackerId FROM IndividualTrackers WHERE UserId = ? AND IsLive = 1").get("user-1"),
      ).toEqual({ TrackerId: "a" });
      await expect(applyTrackerSelectionFence(db, "user-1", 5, { trackerId: "b", lifetimeToken: "b-3" })).resolves.toBe(
        "applied",
      );
      sqlite.exec("UPDATE IndividualTrackers SET Status = 'stopped', IsLive = 0 WHERE TrackerId = 'b'");
      await expect(applyTrackerSelectionFence(db, "user-1", 5, { trackerId: "b", lifetimeToken: "b-3" })).resolves.toBe(
        "superseded",
      );
      expect(sqlite.prepare("SELECT IsLive FROM IndividualTrackers WHERE TrackerId = 'b'").get()).toEqual({
        IsLive: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it("rolls back the watermark and flag together when the D1 batch fails", async () => {
    const { db, sqlite } = setup();
    try {
      sqlite.exec(`
        CREATE TRIGGER reject_selected_player BEFORE UPDATE OF IsLive ON IndividualTrackers
        WHEN NEW.TrackerId = 'b' AND NEW.IsLive = 1 BEGIN SELECT RAISE(ABORT, 'write failed'); END;
      `);
      await expect(
        applyTrackerSelectionFence(db, "user-1", 1, { trackerId: "b", lifetimeToken: "b-1" }),
      ).rejects.toThrow("write failed");
      expect(sqlite.prepare("SELECT * FROM IndividualTrackerSelectionFence").all()).toEqual([]);
      expect(
        sqlite.prepare("SELECT TrackerId FROM IndividualTrackers WHERE UserId = ? AND IsLive = 1").get("user-1"),
      ).toEqual({ TrackerId: "a" });
      sqlite.exec("DROP TRIGGER reject_selected_player");
      await expect(applyTrackerSelectionFence(db, "user-1", 1, { trackerId: "b", lifetimeToken: "b-1" })).resolves.toBe(
        "applied",
      );
    } finally {
      sqlite.close();
    }
  });

  it("rejects unsafe generations", async () => {
    const { db, sqlite } = setup();
    try {
      expect.assertions(6);
      for (const generation of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
        await expect(applyTrackerSelectionFence(db, "user-1", generation, null)).rejects.toThrow(
          "positive safe integer",
        );
      }
      expect(sqlite.prepare("SELECT * FROM IndividualTrackerSelectionFence").all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("upgrades an existing database idempotently and preserves existing trackers", async () => {
    const { db, sqlite } = aSqliteD1Fake();
    try {
      sqlite.exec(`
        CREATE TABLE IndividualTrackers (
          TrackerId TEXT PRIMARY KEY NOT NULL, UserId TEXT NOT NULL, IsLive INTEGER NOT NULL, Status TEXT NOT NULL
        );
        INSERT INTO IndividualTrackers VALUES ('a', 'user-1', 1, 'active');
      `);
      sqlite.exec(migration);
      sqlite.exec(migration);
      expect(sqlite.prepare("SELECT * FROM IndividualTrackers").get()).toEqual({
        TrackerId: "a",
        UserId: "user-1",
        IsLive: 1,
        Status: "active",
      });
      expect(sqlite.prepare("SELECT * FROM IndividualTrackerSelectionFence").all()).toEqual([]);
      expect(sqlite.prepare("SELECT * FROM IndividualTrackerLifetimes").all()).toEqual([]);
      await expect(applyTrackerSelectionFence(db, "user-1", 1, null)).resolves.toBe("applied");
      expect(sqlite.prepare("SELECT IsLive FROM IndividualTrackers WHERE TrackerId = 'a'").get()).toEqual({
        IsLive: 0,
      });
    } finally {
      sqlite.close();
    }
  });
});
