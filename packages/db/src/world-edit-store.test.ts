import { drizzle } from "drizzle-orm/postgres-js";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, test } from "vitest";
import * as schema from "./schema.ts";
import {
  markWorldEditUndone,
  purgeExpiredWorldEditProposals,
  worldEditUndoable,
} from "./world-edit-store.ts";
import { utcClockTimestamp } from "./clock.ts";
import { WORLD_EDIT_PROPOSAL_TTL_SECONDS } from "./world-edits.ts";

const mock = drizzle.mock({ schema });

test("unapplied proposals are purged after a day by the database clock; applied ones stay", () => {
  const { sql, params } = purgeExpiredWorldEditProposals(mock).toSQL();
  expect(sql).toBe(
    'delete from "world_edit_proposals" where ("world_edit_proposals"."applied_at" is null and "world_edit_proposals"."created_at" <= now() - make_interval(secs => $1))',
  );
  expect(params).toEqual([24 * 60 * 60]);
  expect(WORLD_EDIT_PROPOSAL_TTL_SECONDS).toBe(24 * 60 * 60);
});

test("a correction is found by its edit through an index", () => {
  const indexes = getTableConfig(schema.worldCorrections).indexes.map((index) => ({
    name: index.config.name,
    columns: index.config.columns.map((column) => ("name" in column ? column.name : null)),
  }));
  expect(indexes).toContainEqual({ name: "world_corrections_edit_idx", columns: ["edit_id"] });
});

test("the database clock is stamped in UTC, whatever the session's time zone", () => {
  expect(new PgDialect().sqlToQuery(utcClockTimestamp()).sql).toBe(
    "(clock_timestamp() at time zone 'UTC')",
  );
});

test("an undo is stamped by the database clock, like the edit it undoes", () => {
  const { sql, params } = markWorldEditUndone(mock, "e1", "u1").toSQL();
  expect(sql).toBe(
    'update "world_edits" set "undone_at" = (clock_timestamp() at time zone \'UTC\'), "undone_by_user_id" = $1 where "world_edits"."id" = $2',
  );
  expect(params).toEqual(["u1", "e1"]);
});

describe("worldEditUndoable", () => {
  const state = {
    stamped: "2026-12-19 01:00:00.123456+00",
    worldUpdatedAt: "2026-12-19 01:00:00.123456+00",
    worldUpdateRowAt: "2026-12-19 01:00:00.123456+00",
    newerEdit: false,
  };

  test("while nothing has written since the edit", () => {
    expect(worldEditUndoable(state)).toBe(true);
    expect(
      worldEditUndoable({ ...state, stamped: null, worldUpdatedAt: null, worldUpdateRowAt: null }),
    ).toBe(true);
  });

  test("when an older edit stamped the world update row's time", () => {
    expect(worldEditUndoable({ ...state, worldUpdatedAt: "2026-12-19 02:00:00+00" })).toBe(true);
  });

  test("not once a world update wrote since", () => {
    expect(
      worldEditUndoable({
        ...state,
        worldUpdatedAt: "2026-12-19 02:00:00+00",
        worldUpdateRowAt: "2026-12-19 02:00:00+00",
      }),
    ).toBe(false);
  });

  test("not while a newer edit stands", () => {
    expect(worldEditUndoable({ ...state, newerEdit: true })).toBe(false);
  });
});
