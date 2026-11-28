import {execFileSync} from "node:child_process";
import path from "node:path";

export default function setup() {
    const url = process.env.INTEGRATION_DATABASE_URL;
    if (!url) {
        throw new Error("INTEGRATION_DATABASE_URL must point at a disposable Postgres database; its tables are truncated");
    }
    const bin = path.resolve("node_modules/.bin/pg-migrations");
    execFileSync(bin, ["apply", "--directory", "migrations", "--database", url], {stdio: "inherit"});
}
