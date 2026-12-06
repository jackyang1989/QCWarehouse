import assert from "node:assert/strict";

type Queryable = {
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>;
};

/**
 * Resets the `public` schema in an isolated `qcw_test` database without exceeding
 * vanilla PostgreSQL 16's default `max_locks_per_transaction = 64` shared lock ceiling.
 */
export async function resetTestPublicSchema(db: Queryable): Promise<void> {
  const { rows } = await db.query<{ name: string }>(`SELECT current_database() AS name`);
  const dbName = rows[0]?.name ?? "";
  assert.match(dbName, /^qcw_test(?:-[a-z0-9-]+)?$/, `Refusing to reset non-test database '${dbName}'.`);

  const views = (
    await db.query<{ relname: string; relkind: string }>(
      `SELECT c.relname, c.relkind::text AS relkind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
       ORDER BY c.relname`,
    )
  ).rows;
  const plainViews = views.filter((r) => r.relkind === "v").map((r) => `"public"."${r.relname.replace(/"/g, '""')}"`);
  const matViews = views.filter((r) => r.relkind === "m").map((r) => `"public"."${r.relname.replace(/"/g, '""')}"`);

  for (let i = 0; i < matViews.length; i += 25) {
    await db.query(`DROP MATERIALIZED VIEW IF EXISTS ${matViews.slice(i, i + 25).join(", ")} CASCADE`);
  }
  for (let i = 0; i < plainViews.length; i += 25) {
    await db.query(`DROP VIEW IF EXISTS ${plainViews.slice(i, i + 25).join(", ")} CASCADE`);
  }

  const tables = (
    await db.query<{ relname: string }>(
      `SELECT c.relname
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
       ORDER BY c.relname`,
    )
  ).rows.map((r) => `"public"."${r.relname.replace(/"/g, '""')}"`);

  // Drop in autocommit chunks of 5 so cascading FK/index/trigger locks stay far below 6,400 slots.
  for (let i = 0; i < tables.length; i += 5) {
    await db.query(`DROP TABLE IF EXISTS ${tables.slice(i, i + 5).join(", ")} CASCADE`);
  }

  await db.query(`DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;`);
}
