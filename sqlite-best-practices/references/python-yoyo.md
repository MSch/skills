# Example: Python sqlite3 and Yoyo

Use this reference only for this stack. Implement the operating model in `SKILL.md`; these fragments illustrate the Python transaction and Yoyo execution portions, not a complete maintenance runner.

## Application-Owned Transactions

For Python 3.12+, use `autocommit=True` for application-owned explicit-SQL transactions. The connection remains in SQLite autocommit mode between explicit transactions. Use SQL `BEGIN`, `COMMIT`, and `ROLLBACK`: Python's `conn.commit()` and `conn.rollback()` do nothing with this setting.

```python
import sqlite3
from contextlib import closing

def adjust_balance(db_path, account_id, delta):
    # Caller holds shared maintenance access for this entire function.
    # WAL was enabled during database initialization.
    with closing(sqlite3.connect(db_path, autocommit=True, timeout=5.0)) as conn:
        conn.execute("PRAGMA foreign_keys = ON").close()
        conn.execute("PRAGMA synchronous = FULL").close()
        conn.execute("BEGIN IMMEDIATE").close()
        try:
            with closing(conn.execute(
                "SELECT balance FROM account WHERE id = ?", (account_id,)
            )) as cursor:
                row = cursor.fetchone()
            if row is None:
                raise ValueError("Account does not exist")
            if row[0] + delta < 0:
                raise ValueError("Insufficient balance")
            conn.execute(
                "UPDATE account SET balance = balance + ? WHERE id = ?",
                (delta, account_id),
            ).close()
            conn.execute("COMMIT").close()
        except BaseException:
            if conn.in_transaction:
                try:
                    conn.execute("ROLLBACK").close()
                except sqlite3.Error:
                    pass  # Preserve the original error; closing discards this connection.
            raise
```

Here `BEGIN IMMEDIATE` protects the read-then-write decision. Put this transaction and cleanup behavior in the application's shared write helper. Use the five-second timeout unless the application specifies another latency budget; verify connection settings in the central connection factory.

For older Python versions, `isolation_level=None` provides explicit-SQL transaction control. On Python 3.12+, that setting only has an effect with `autocommit=sqlite3.LEGACY_TRANSACTION_CONTROL`. Avoid mixing these choices with a framework that already owns transactions. Python's `with conn:` does not close the connection; `closing()` above does.

## Yoyo-Owned Migrations

Use Yoyo's public backend and migration APIs inside the exclusive application maintenance gate, after backup verification. Let Yoyo own its connections and transactions. Close the exclusive SQLite backup connection before Yoyo opens its own connections; retain the application gate until all migration work and cleanup finish.

The public API sequence is:

```python
from yoyo import get_backend, read_migrations

def apply_pending(database_uri, migrations_dir):
    migrations = read_migrations(migrations_dir)
    with get_backend(database_uri) as backend:
        with backend.lock():
            backend.apply_migrations(backend.to_apply(migrations))
```

This fragment serializes cooperating Yoyo migrators. Its caller must hold exclusive application maintenance access, complete the required backup before backend construction, and verify the result afterward. Backend construction itself can write bookkeeping data. The fragment also needs the connection configuration integration described below; configuring the application's connection factory alone is insufficient.

The following details were checked against **Yoyo 9.0.0**; verify them when changing versions:

- The SQLite backend sets `isolation_level=None` and opens a `file:...?cache=shared` connection. Leave its transaction control with Yoyo rather than substituting the application example's configuration.
- Backend construction creates `yoyo_lock`; `to_apply()` can initialize or upgrade the internal history schema. Neither is a safe read-only readiness probe on an uninitialized database.
- Migration execution uses `copy()` to create another backend with an independent connection. Configuring the outer connection alone does not configure that copy. Use a version-tested backend integration that applies foreign-key enforcement, synchronous mode, and the busy timeout to each created connection, allowing explicit rebuild exceptions. Preserve Yoyo's connection ownership and transaction control.
- The copied backend's context manager closes its connection after the migration body. Overriding `copy()` to share one connection without changing ownership closes it before Yoyo logs and marks the migration. It can leave committed changes without an applied record. Avoid this workaround; a necessary custom adapter must define transaction and close ownership and be tested through marking, rollback, and a second run.

Use the checkpoint-and-copy backup sequence in `SKILL.md`. Where the platform requires its backup-API substitution, Python provides `source.backup(destination)`. Keep the application maintenance gate held, verify the backup, and close all backup connections before constructing Yoyo's backend. Retain the backup after migration.

Sources: [Python transaction control](https://docs.python.org/3/library/sqlite3.html#transaction-control), [connection cleanup](https://docs.python.org/3/library/sqlite3.html#how-to-use-the-connection-context-manager), [Yoyo public API](https://ollycope.com/software/yoyo/latest/#calling-yoyo-from-python-code), and [Yoyo 9.0.0 distribution source](https://pypi.org/project/yoyo-migrations/9.0.0/#files).
