import type {Queryable} from "@databases/pg";
import db, {sql} from "./database.js";

/**
 * Time limits for a locked transaction, passed as @databases/pg transaction options, which apply them with
 * set_config(..., is_local) so they only affect that transaction.
 * transactionTimeoutMilliseconds is deliberately left out: transaction_timeout needs Postgres 17.
 */
export interface LockTimeouts {
    lockTimeoutMilliseconds: number;
    idleInTransactionSessionTimeoutMilliseconds: number;
    statementTimeoutMilliseconds?: number;
}

/** Run claiming holds its lock for one select and one insert, so a long wait means the holder is stuck. */
export const DISPATCH_LOCK_TIMEOUTS: LockTimeouts = {
    lockTimeoutMilliseconds: 5_000,
    idleInTransactionSessionTimeoutMilliseconds: 10_000,
};

/**
 * A hooks-cache reload can hold its lock while it clones the repo (the transaction sits idle meanwhile), so these
 * limits are generous: they only stop a hung clone from blocking reloads of the branch forever.
 * statement_timeout is raised too, because the lock wait itself is a statement.
 */
export const HOOKS_CACHE_LOCK_TIMEOUTS: LockTimeouts = {
    lockTimeoutMilliseconds: 120_000,
    statementTimeoutMilliseconds: 120_000,
    idleInTransactionSessionTimeoutMilliseconds: 600_000,
};

/**
 * Runs `fn` inside a transaction holding a Postgres transaction-scoped advisory lock on the
 * (key1, key2) pair. The lock is released when the transaction commits or rolls back. Errors
 * (lock or callback, including a timeout from `timeouts`) propagate to the caller, which decides how to handle them.
 */
export async function withAdvisoryLock<T>(key1: string, key2: string, timeouts: LockTimeouts, fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return db.tx(async (tx) => {
        await tx.query(sql`SELECT pg_advisory_xact_lock(hashtext(${key1}), hashtext(${key2}))`);
        return fn(tx);
    }, timeouts);
}
