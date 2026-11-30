import {vi} from "vitest";

// Direct-push candidate lookups query Postgres; keep every suite off the real DB by default.
// The factory is lazy (runs on first import of the module), so each test file's own
// vi.mock("../src/db/database") is already registered and nothing real is loaded early.
// vi.clearAllMocks() only clears call history, so the stub survives it. Tests of the real
// lookup (test/direct_push.test.ts) restore it with mockRestore().
vi.mock("../src/direct_push.js", async (importOriginal) => {
    const mod = await importOriginal<typeof import("../src/direct_push.js")>();
    vi.spyOn(mod.DirectPush.prototype, "findCandidateHooks").mockResolvedValue(new Map());
    return mod;
});

// onPush candidate lookups query Postgres too: no trusted hooks, the default branch counts as loaded, and no
// run of the push is claimed yet.
// Tests of the real lookups (test/on_push.test.ts) restore them with mockRestore().
vi.mock("../src/on_push.js", async (importOriginal) => {
    const mod = await importOriginal<typeof import("../src/on_push.js")>();
    vi.spyOn(mod.OnPush.prototype, "findTrustedHooks").mockResolvedValue([]);
    vi.spyOn(mod.OnPush.prototype, "hasHooksForBranch").mockResolvedValue(true);
    vi.spyOn(mod.OnPush.prototype, "allClaimed").mockResolvedValue(false);
    return mod;
});
