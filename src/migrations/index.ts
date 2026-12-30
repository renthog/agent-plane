import { SqliteMigrator } from "@effect/sql-sqlite-node";
import { migration0001WorkerTables } from "./0001_worker_tables.ts";

export const migrationsLoader = SqliteMigrator.fromRecord({
  "0001_worker_tables": migration0001WorkerTables,
});

export const MigrationsLive = SqliteMigrator.layer({
  loader: migrationsLoader,
});
