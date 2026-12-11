import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { aFakeEnvWith, fakeD1Response } from "../../../base/fakes/env.fake";
import { DatabaseService } from "../database";
import { aFakeIndividualTrackersRow } from "../fakes/database.fake";

type BoundValue = string | number | null;

function toBoundValue(value: unknown): BoundValue {
  if (typeof value === "string" || typeof value === "number" || value === null) {
    return value;
  }
  throw new Error("Unexpected D1 value");
}

describe("individual series tracker creation", () => {
  let sqlite: DatabaseSync;
  let service: DatabaseService;

  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON");
    sqlite.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
    const env = aFakeEnvWith();
    const statements = new Map<D1PreparedStatement, { query: string; values: BoundValue[] }>();
    vi.spyOn(env.DB, "prepare").mockImplementation((query) => {
      const statement = mock<D1PreparedStatement>();
      const entry: { query: string; values: BoundValue[] } = { query, values: [] };
      statements.set(statement, entry);
      statement.bind.mockImplementation((...values: unknown[]) => {
        entry.values = values.map(toBoundValue);
        return statement;
      });
      return statement;
    });
    vi.spyOn(env.DB, "batch").mockImplementation(async (batch) => {
      sqlite.exec("BEGIN");
      try {
        const results = batch.map((statement) => {
          const entry = statements.get(statement);
          if (entry == null) {
            throw new Error("Missing prepared statement");
          }
          const prepared = sqlite.prepare(entry.query);
          if (entry.query.trimStart().startsWith("SELECT")) {
            return { ...fakeD1Response, results: prepared.all(...entry.values) };
          }
          const result = prepared.run(...entry.values);
          return {
            ...fakeD1Response,
            meta: { ...fakeD1Response.meta, changes: Number(result.changes) },
            results: [],
          };
        });
        sqlite.exec("COMMIT");
        return await Promise.resolve(results);
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    });
    service = new DatabaseService({ env });
  });

  afterEach(() => {
    sqlite.close();
  });

  it("reuses a user's source, enforces their limit, and permits other users", async () => {
    const first = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-1", Xuid: "", Status: "active" });
    const duplicate = aFakeIndividualTrackersRow({ TrackerId: "t2", UserId: "user-1", Xuid: "", Status: "active" });
    const otherUser = aFakeIndividualTrackersRow({ TrackerId: "t3", UserId: "user-2", Xuid: "", Status: "active" });

    expect(await service.createIndividualSeriesTracker(first, "guild", 5, 1)).toEqual({
      tracker: first,
      created: true,
    });
    expect(await service.createIndividualSeriesTracker(duplicate, "guild", 5, 1)).toEqual({
      tracker: first,
      created: false,
    });
    expect(await service.createIndividualSeriesTracker(duplicate, "guild", 6, 1)).toBeNull();
    expect(await service.createIndividualSeriesTracker(otherUser, "guild", 5, 1)).toEqual({
      tracker: otherUser,
      created: true,
    });
    expect(sqlite.prepare("SELECT TrackerId FROM IndividualTrackers ORDER BY TrackerId").all()).toEqual([
      { TrackerId: "t1" },
      { TrackerId: "t3" },
    ]);
  });

  it("rolls back the tracker if its source cannot be inserted", async () => {
    const tracker = aFakeIndividualTrackersRow({ TrackerId: "t1", UserId: "user-1", Xuid: "", Status: "active" });

    await expect(service.createIndividualSeriesTracker(tracker, "guild", -1, 5)).rejects.toThrow();
    expect(sqlite.prepare("SELECT TrackerId FROM IndividualTrackers").all()).toEqual([]);
  });
});
