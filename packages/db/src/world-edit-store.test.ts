import { drizzle } from "drizzle-orm/postgres-js";
import { getTableConfig } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import * as schema from "./schema.ts";
import { purgeExpiredWorldEditProposals } from "./world-edit-store.ts";
import { WORLD_EDIT_PROPOSAL_TTL_SECONDS } from "./world-edits.ts";

const mock = drizzle.mock({ schema });

test("expired proposals are purged after a day, applied or not, by the database clock", () => {
  const { sql, params } = purgeExpiredWorldEditProposals(mock).toSQL();
  expect(sql).toBe(
    'delete from "world_edit_proposals" where "world_edit_proposals"."created_at" <= now() - make_interval(secs => $1)',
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
