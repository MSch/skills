---
name: sqlite-best-practices
description: Implement and review a prescribed SQLite application pattern for schemas, read/write scopes, migration coordination, and pre-migration backups.
---

# SQLite Best Practices

Use this operating model for application-owned SQLite databases on local storage. Implement it through the application's driver and framework; helper names and language syntax may vary, but the transaction, locking, and backup contracts below must hold. Apply it within the requested scope.

Use the stated defaults. Depart from them only for a concrete compatibility or deployment constraint, and explain the replacement and which guarantees it preserves. In-memory databases and managed SQLite services require their supported equivalents for file-specific operations.

## Schema

- Use `STRICT` for new ordinary tables. It requires SQLite 3.37 or later and accepts `INT`, `INTEGER`, `REAL`, `TEXT`, `BLOB`, and `ANY`. Choose representations for dates and booleans deliberately. Exempt virtual tables and tool-managed schemas; document compatibility exceptions.
- Enforce database invariants with explicit types, `NOT NULL`, `CHECK`, `UNIQUE`, and foreign keys.
- In versioned migrations, use plain `CREATE TABLE` when an unexpected existing table must fail migration. Do not hide schema drift with `IF NOT EXISTS`.

## Connections

- Centralize connection configuration and ownership. Apply connection-local settings to every application connection, including pooled and worker connections. Configure migration connections explicitly, accounting for connections created by the migration tool.
- Enable and verify `PRAGMA foreign_keys = ON` before transactions begin.
- Initialize file-backed databases with `PRAGMA journal_mode = WAL` and verify the returned mode. WAL persists; do not try to change journal mode on each request. Do not place an ordinary WAL database on a network filesystem shared by clients on different hosts.
- Set a bounded busy timeout on every connection; use five seconds unless the application has a different explicit latency budget. Use `synchronous=FULL` for durable commits. Use `NORMAL` only when loss of recent commits after a power or OS failure is an accepted application requirement.
- Keep connections in SQLite autocommit mode outside explicit transaction scopes. Let one layer own transaction control; adapt framework APIs to this contract instead of layering independent transaction managers.
- Acquire and release connections through scoped ownership. Close owned connections and return borrowed connections only after their transactions and cursors have ended. Workers may reuse connections, but must release them for maintenance.
- Never let unrelated concurrent tasks interleave work on a connection with an active transaction. Respect the driver's rules for asynchronous transaction callbacks; commit only after all work has completed.

## Read and Write Scopes

Expose distinct operations for these three contracts, using helpers or equivalent framework APIs:

- **Statement-scoped reads:** use an autocommit connection with `PRAGMA query_only = ON`. Do not issue `BEGIN` for independent queries. Consume or close cursors and iterators promptly so they do not retain snapshots.
- **Consistent read snapshots:** enable `query_only`, issue `BEGIN`, run related queries on the same connection, then commit or roll back promptly. The snapshot begins with the first database read, not with `BEGIN` alone.
- **Writes:** route application mutations through a scope that issues `BEGIN IMMEDIATE`, commits on success, and rolls back any remaining transaction on body or commit failure. Preserve the original failure. Although a standalone statement is already atomic, use this write scope consistently for ownership and contention handling.

Lease a connection exclusively to its scope. Use separate read/write connections or reset and verify connection-local settings before reuse; never toggle `query_only` underneath another borrower. It is an accidental-write guard, not a security boundary.

Keep write transaction bodies short and database-only. Complete network calls, file operations, sleeps, and expensive computation before entering the scope. Revalidate prepared candidates inside the transaction before applying a bounded mutation. Coordinate external side effects through an explicit protocol, such as an outbox; SQLite rollback cannot undo them.

Reject accidental nested transactions; use explicit savepoints where nesting is required. `BEGIN IMMEDIATE` can still fail with `SQLITE_BUSY`. Bound retries, retry only understood transient failures, and restart the transaction and its reads when its snapshot is stale. Instrument write scopes against an application-defined duration budget.

## Migration Coordination

- Use a migration history tool and an application-level shared/exclusive maintenance gate. Normal clients hold shared access for the lifetime of their open database connections; the migrator holds exclusive access. A separate lock file with shared/exclusive OS locks is one implementation. Acquire the gate before opening SQLite and close connections before releasing it.
- Drain workers and pools before maintenance, prevent new application connections, and bound lock waits. Every client must participate in the gate or be stopped for the entire maintenance window, including administrative tools. The migration tool's own lock only serializes its migrators; it does not replace this gate.
- Keep exclusive maintenance ownership from the pending-state recheck through backup, migration, verification, and connection cleanup. Never release it between backup and migration.
- Do not hold an exclusive SQLite connection while a migration tool opens additional connections. Close the backup connection before handing control to such a tool, while retaining the application gate. If exclusive SQLite locking is needed throughout migration, use a tested tool integration with compatible connection ownership.

## Migration Sequence

1. Read the complete migration set from disk.
2. Under shared maintenance access, use a genuinely read-only pending-state probe for the fast path. Return if nothing is pending. If the tool cannot check without initializing or upgrading its bookkeeping, skip this fast path.
3. Drain clients and acquire exclusive maintenance access. Recheck pending state with a read-only probe where available. Determine whether a nonempty database already exists before opening a connection that could create it. Do not reuse an existence check made before releasing and reacquiring the gate.
4. Back up an existing database using the procedure below before any migration-tool initialization or schema/history changes. Skip backup only for a new, empty database. When no read-only probe exists, back up before invoking the tool even if it may subsequently find no pending migrations.
5. Initialize the migration tool, recheck its pending set, and apply migrations through its transaction and history mechanism.
6. Verify the resulting schema/history and foreign-key integrity. Close migration connections before releasing exclusive maintenance access. On failure, stop startup, retain the backup, and report the failed migration; do not silently proceed or restore over the database.

For table rebuilds that require disabling foreign keys, disable them on the migration connection before starting its transaction, run and inspect `foreign_key_check` before committing, and restore enforcement afterward. Follow SQLite's documented rebuild procedure.

## Pre-Migration Backup

For local file-backed databases, use this sequence while holding exclusive maintenance access:

1. Open a fresh dedicated backup connection and set `locking_mode=EXCLUSIVE` before its first database access, including any journal-mode query. Then perform a real schema read to acquire the lock, consume or close its cursor, and verify WAL mode. Do not reuse a connection that already accessed the database in normal locking mode. `SELECT 1` does not touch the database file; `BEGIN EXCLUSIVE` does not exclude WAL readers.
2. Outside an active transaction, run `PRAGMA wal_checkpoint(TRUNCATE)`. Inspect the result: fail if `busy` is nonzero or checkpointed frames differ from log frames. Do not copy after an unsuccessful checkpoint.
3. Copy the main database to a unique path in a local backup directory while retaining the exclusive SQLite connection. Use a reflink copy on supported storage, for example `cp --reflink=always -- <db> <backup>`. Abort migration on copy failure; never overwrite an earlier backup.
4. Close the backup connection, keeping the application maintenance gate held. Open the backup independently, require `PRAGMA quick_check` to return `ok`, and close it before continuing. Treat a failed verification as a failed backup.

If the platform cannot provide this locked file-copy mechanism, use the SQLite backup API or the platform's consistent snapshot API instead. This is a portability substitution: keep the same maintenance window, unique destination, verification, and failure behavior. Never copy only the main file of a live WAL database without the checkpoint and exclusion steps above.

Keep backups after both successful and failed migrations. Do not delete them in the migration command; retention cleanup is a separate operation with an explicit policy. Verify restoration as part of testing the backup integration.

## Startup and Reloaders

Run migrations through a deliberate command or a serialized server entrypoint before accepting application traffic. Do not execute them from module imports, reloaded app factories, or repeated lifecycle callbacks.

Startup must check schema compatibility using a read-only path. Fail with an actionable migration command when migration is required. Wait only if an identified migration process is running, with a deadline and an actionable timeout; never poll indefinitely for work that nobody will perform.

## Verification and References

When changing this infrastructure, verify read scopes reject writes, snapshots remain consistent, write scopes commit and roll back (including commit failure), and maintenance excludes clients. Use separate connections or processes for contention tests. Verify repeated migration runs, backup failure stopping migration, and restoration from a produced backup.

- [SQLite transactions](https://www.sqlite.org/lang_transaction.html), [WAL](https://www.sqlite.org/wal.html), and [connection pragmas](https://www.sqlite.org/pragma.html).
- [STRICT tables](https://www.sqlite.org/stricttables.html), [schema rebuilds](https://www.sqlite.org/lang_altertable.html#making_other_kinds_of_table_schema_changes), and [backup API](https://www.sqlite.org/backup.html).
- For Python's `sqlite3` or Yoyo, read [the Python/Yoyo example](references/python-yoyo.md) for stack-specific transaction and connection ownership details. The operating model above still applies.
