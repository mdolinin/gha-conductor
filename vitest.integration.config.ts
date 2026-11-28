import {defineConfig} from "vitest/config";

// Integration tests run against a real, disposable Postgres. They never read .env: set
// INTEGRATION_DATABASE_URL explicitly, e.g. postgres://postgres@localhost:5432/gha_conductor_it
// The database is migrated in globalSetup and tables are truncated between tests.
export default defineConfig({
    test: {
        include: ["test/integration/**/*.test.ts"],
        globalSetup: ["test/integration/global-setup.ts"],
        env: {DATABASE_URL: process.env.INTEGRATION_DATABASE_URL ?? ""},
        fileParallelism: false,
        testTimeout: 20000,
    },
});
