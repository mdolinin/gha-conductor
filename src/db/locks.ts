import type {Queryable} from "@databases/pg";
import db, {sql} from "./database.js";

/**
 * Runs `fn` inside a transaction holding a Postgres transaction-scoped advisory lock on the
 * (key1, key2) pair. The lock is released when the transaction commits or rolls back. Errors
 * (lock or callback) propagate to the caller, which decides how to handle them.
 */
export async function withAdvisoryLock<T>(key1: string, key2: string, fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return db.tx(async (tx) => {
        await tx.query(sql`SELECT pg_advisory_xact_lock(hashtext(${key1}), hashtext(${key2}))`);
        return fn(tx);
    });
}
