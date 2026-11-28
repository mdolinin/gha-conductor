import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["test/**/*.test.ts"],
        // needs a real Postgres; run with `yarn test:integration`
        exclude: ["test/integration/**", "node_modules/**"],
        setupFiles: ["test/setup.ts"],
        coverage: {
            provider: "v8",
        },
    },
});