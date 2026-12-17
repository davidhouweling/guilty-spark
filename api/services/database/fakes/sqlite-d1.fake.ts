import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { aFakeEnvWith, aFakePreparedStatement, fakeD1Response } from "../../../base/fakes/env.fake";

type BoundValue = string | number | null;

export function aSqliteD1Fake(): { sqlite: DatabaseSync; db: D1Database } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const { DB: db } = aFakeEnvWith();
  const statements = new Map<D1PreparedStatement, { query: string; values: BoundValue[] }>();
  vi.spyOn(db, "prepare").mockImplementation((query) => {
    const statement: D1PreparedStatement = aFakePreparedStatement();
    vi.spyOn(statement, "bind").mockImplementation((...values: unknown[]) => {
      const boundValues: BoundValue[] = [];
      for (const value of values) {
        if (typeof value !== "string" && typeof value !== "number" && value !== null) {
          throw new Error("Unsupported SQLite binding");
        }
        boundValues.push(value);
      }
      statements.set(statement, { query, values: boundValues });
      return statement;
    });
    return statement;
  });
  vi.spyOn(db, "batch").mockImplementation(async (batch) => {
    sqlite.exec("BEGIN");
    try {
      const results = batch.map((statement) => {
        const { query, values } = Preconditions.checkExists(statements.get(statement));
        const result = sqlite.prepare(query).run(...values);
        return { ...fakeD1Response, meta: { ...fakeD1Response.meta, changes: Number(result.changes) }, results: [] };
      });
      sqlite.exec("COMMIT");
      return await Promise.resolve(results);
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  });
  return { sqlite, db };
}
