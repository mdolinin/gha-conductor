import {afterAll, beforeEach, describe, expect, it} from "vitest";
import db, {gha_hooks, gha_workflow_runs, sql} from "../../src/db/database.js";
import {DirectPush} from "../../src/direct_push.js";
import {Hooks, mapToHook} from "../../src/hooks.js";
import {DISPATCH_LOCK_TIMEOUTS, HOOKS_CACHE_LOCK_TIMEOUTS, withAdvisoryLock} from "../../src/db/locks.js";
import {DIRECT_PUSH, hooksYaml, ON_PUSH_YAML, REPO, resetDb, seedHooks, silentLog} from "./helpers.js";

const SHA = "2222222222222222222222222222222222222222";

afterAll(() => db.dispose());

describe("direct push hooks in Postgres", () => {
    beforeEach(resetDb);

    it("stores directPush pushers and markers as TEXT[] and leaves them NULL when not opted in", async () => {
        await seedHooks(hooksYaml(DIRECT_PUSH));
        await seedHooks(hooksYaml(""), {path: "apps/other/.gha.yaml"});
        const rows = await gha_hooks(db).find({repo_full_name: REPO}).orderByAsc("id").all();
        const opted = rows.filter(r => r.path_to_gha_yaml === "apps/example-app/.gha.yaml");
        const plain = rows.filter(r => r.path_to_gha_yaml === "apps/other/.gha.yaml");
        expect(opted).toHaveLength(2); // one row per destination branch matcher
        for (const row of opted) {
            expect(row.direct_push_pushers).toEqual(["release-bot"]);
            expect(row.direct_push_message_matchers).toEqual(["bump image"]);
        }
        expect(plain).toHaveLength(2);
        for (const row of plain) {
            expect(row.direct_push_pushers).toBeNull();
            expect(row.direct_push_message_matchers).toBeNull();
        }
    });

    it("findCandidateHooks returns only allow-listed pushers' hooks for the pushed branch", async () => {
        await seedHooks(hooksYaml(DIRECT_PUSH));
        await seedHooks(hooksYaml(DIRECT_PUSH), {branch: "release"});
        const directPush = new DirectPush(silentLog);

        const main = await directPush.findCandidateHooks(REPO, "main", "release-bot");
        expect([...main.keys()]).toEqual(["platform-example-app-deploy"]);
        const [hook] = main.get("platform-example-app-deploy")!;
        expect(hook).toMatchObject({
            branch: "main",
            destination_branch_matcher: "main",
            direct_push_pushers: ["release-bot"],
            direct_push_message_matchers: ["bump image"],
        });
        expect(main.get("platform-example-app-deploy")).toHaveLength(1);

        expect((await directPush.findCandidateHooks(REPO, "main", "someone-else")).size).toBe(0);
        expect((await directPush.findCandidateHooks(REPO, "main", "Release-Bot")).size).toBe(0);
        expect((await directPush.findCandidateHooks(REPO, "release", "release-bot")).get("platform-example-app-deploy")![0].branch).toBe("release");
    });
});

describe("onPush hooks in Postgres", () => {
    beforeEach(resetDb);

    it("stores an onPush row with push_trigger_conditions JSONB", async () => {
        const conditions = {branchMatchesAny: ["agent/*"], anyOf: [{pusherIsAny: ["agent-bot"]}]};
        await gha_hooks(db).insert({
            repo_full_name: REPO, branch: "main", hook: "onPush", hook_name: "push-deploy", pipeline_name: "deploy",
            pipeline_unique_prefix: "p", pipeline_params: {}, file_changes_matcher: "",
            push_trigger_conditions: conditions,
        });
        const rows = await gha_hooks(db).find({repo_full_name: REPO}).all();
        expect(rows).toHaveLength(1);
        expect(rows[0].hook).toBe("onPush");
        expect(rows[0].push_trigger_conditions).toEqual(conditions);
    });
});

describe("workflow run records in Postgres", () => {
    const hooks = new Hooks(silentLog);
    // a direct-push record, or with a PR number the record the PR merge path builds
    const run = (prNumber: number | null = null) => (hooks as any).buildRunRecord("platform-example-app-deploy", SHA, SHA, "deploy",
        {PIPELINE_NAME: "deploy"}, prNumber, 7, "onBranchMerge", REPO, false, prNumber === null ? "push" : "pull_request");

    beforeEach(resetDb);

    it("createNewRun stores a push run without a PR number and defaults PR runs to pull_request", async () => {
        const push = await hooks.createNewRun("p", SHA, SHA, "deploy", {}, null, 7, "onBranchMerge", REPO, false, "push");
        const pr = await hooks.createNewRun("p", SHA, SHA, "deploy", {}, 12, 8, "onBranchMerge", REPO);
        const rows = await gha_workflow_runs(db).find({repo_full_name: REPO}).orderByAsc("id").all();
        expect(rows.map(r => [r.id, r.pr_number, r.trigger_event])).toEqual([[push.id, null, "push"], [pr.id, 12, "pull_request"]]);
    });

    it("defaults hook_config to trusted", async () => {
        await hooks.createNewRun("p", SHA, SHA, "deploy", {}, null, 7, "onBranchMerge", REPO, false, "push");
        const rows = await gha_workflow_runs(db).find({repo_full_name: REPO}).all();
        expect(rows[0].hook_config).toBe("trusted");
    });

    it("rejects a hook_config other than trusted or draft", async () => {
        await expect(hooks.createNewRun("p", SHA, SHA, "deploy", {}, null, 7, "onPush", REPO, false, "push", "x" as any))
            .rejects.toThrow(/gha_workflow_runs_hook_config_check/);
        await hooks.createNewRun("p", SHA, SHA, "deploy", {}, null, 7, "onPush", REPO, false, "push", "draft");
        expect(await gha_workflow_runs(db).count({repo_full_name: REPO})).toBe(1);
    });

    it("claimRun claims a commit once per branch", async () => {
        expect(await hooks.claimRun(run(), "main")).not.toBeNull();
        expect(await hooks.claimRun(run(), "main")).toBeNull();
        // a PR merge record for the same commit blocks a direct push and vice versa
        expect(await hooks.claimRun(run(12), "main")).toBeNull();
        // the same commit promoted to another branch is a separate run
        expect(await hooks.claimRun(run(), "release")).not.toBeNull();
        const rows = await gha_workflow_runs(db).find({repo_full_name: REPO}).orderByAsc("id").all();
        expect(rows.map(r => r.branch)).toEqual(["main", "release"]);
    });

    it("claimRun keeps trusted and draft claims separate", async () => {
        const pushRun = (hookConfig: "trusted" | "draft") => (hooks as any).buildRunRecord("platform-example-app-deploy", SHA, SHA,
            "deploy", {PIPELINE_NAME: "deploy"}, null, 7, "onPush", REPO, false, "push", hookConfig);
        expect(await hooks.claimRun(pushRun("trusted"), "agent/x")).not.toBeNull();
        expect(await hooks.claimRun(pushRun("draft"), "agent/x")).not.toBeNull();
        expect(await hooks.claimRun(pushRun("draft"), "agent/x")).toBeNull();
        expect(await hooks.claimRun(pushRun("trusted"), "agent/x")).toBeNull();
        // an onBranchMerge run of the same prefix and commit is a separate claim from onPush runs
        expect(await hooks.claimRun(run(), "agent/x")).not.toBeNull();
        const rows = await gha_workflow_runs(db).find({repo_full_name: REPO}).orderByAsc("id").all();
        expect(rows.map(r => [r.hook, r.hook_config, r.trigger_event])).toEqual([
            ["onPush", "trusted", "push"], ["onPush", "draft", "push"], ["onBranchMerge", "trusted", "push"],
        ]);
    });

    it("claimRun does not let a failed, unbound dispatch block a retry", async () => {
        const first = await hooks.claimRun(run(), "main");
        await gha_workflow_runs(db).update({id: first!.id}, {status: "completed", conclusion: "failure"});
        expect(await hooks.claimRun(run(), "main")).not.toBeNull();
        // once a run is bound to a GitHub workflow run, a failure no longer frees the commit (re-runs use reRunWorkflow)
        const rows = await gha_workflow_runs(db).find({repo_full_name: REPO}).orderByDesc("id").all();
        await gha_workflow_runs(db).update({id: rows[0].id}, {workflow_run_id: 99, status: "completed", conclusion: "failure"});
        expect(await hooks.claimRun(run(), "main")).toBeNull();
    });

    it("claimRun lets exactly one of many concurrent claims win", async () => {
        const results = await Promise.all(Array.from({length: 8}, (_, i) =>
            hooks.claimRun(run(i % 2 === 0 ? null : 12), "main")));
        expect(results.filter(r => r !== null)).toHaveLength(1);
        expect(await gha_workflow_runs(db).count({repo_full_name: REPO})).toBe(1);
    });

    it("claimRun waits for the dispatch lock and sees a run committed by its holder", async () => {
        let claims: Promise<unknown>[] = [];
        await withAdvisoryLock(REPO, "dispatch:main", DISPATCH_LOCK_TIMEOUTS, async (tx) => {
            // claims started while another dispatch holds the lock must queue behind it, not race it
            claims = Array.from({length: 4}, () => hooks.claimRun(run(), "main"));
            await new Promise(resolve => setTimeout(resolve, 300));
            await gha_workflow_runs(tx).insert({...run(12), branch: "main"});
        });
        expect(await Promise.all(claims)).toEqual([null, null, null, null]);
        expect(await gha_workflow_runs(db).count({repo_full_name: REPO})).toBe(1);
    });
});

describe("onPush hooks in Postgres", () => {
    beforeEach(resetDb);

    it("stores push_trigger_conditions as JSONB and round-trips through mapToHook", async () => {
        await seedHooks(ON_PUSH_YAML);
        await seedHooks(hooksYaml(""), {path: "apps/other/.gha.yaml"});
        const rows = await gha_hooks(db).find({repo_full_name: REPO, hook: "onPush"}).all();
        expect(rows).toHaveLength(1);
        const [row] = rows;
        expect(row.file_changes_matcher).toBe("");
        expect(row.destination_branch_matcher).toBeNull();
        expect(row.direct_push_pushers).toBeNull();
        const hook = mapToHook(row);
        expect(hook.push_trigger_conditions).toEqual({
            branchMatchesAny: ["main"],
            fileChangesMatchAny: ["apps/example-app/src/**"],
            anyOf: [{pusherIsAny: ["release-bot"]}, {commitMessageContainsAny: ["bump image"]}],
        });
        const other = await gha_hooks(db).find({repo_full_name: REPO, hook: "onBranchMerge"}).all();
        expect(mapToHook(other[0]).push_trigger_conditions).toBeUndefined();
    });
});

describe("advisory lock timeouts in Postgres", () => {
    const fast = {lockTimeoutMilliseconds: 200, idleInTransactionSessionTimeoutMilliseconds: 10_000};
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    it("a waiter gives up with lock_not_available when the holder keeps the lock past its lock timeout", async () => {
        let waiter: Promise<unknown> = Promise.resolve();
        await withAdvisoryLock(REPO, "dispatch:main", DISPATCH_LOCK_TIMEOUTS, async () => {
            waiter = withAdvisoryLock(REPO, "dispatch:main", fast, async () => "ran");
            await expect(waiter).rejects.toMatchObject({code: "55P03"});
        });
        // the lock is free again once the holder commits
        await expect(withAdvisoryLock(REPO, "dispatch:main", fast, async () => "ran")).resolves.toBe("ran");
    });

    it("a waiter for a different key is not blocked", async () => {
        await withAdvisoryLock(REPO, "dispatch:main", DISPATCH_LOCK_TIMEOUTS, async () => {
            await expect(withAdvisoryLock(REPO, "dispatch:release", fast, async () => "ran")).resolves.toBe("ran");
        });
    });

    it("an idle holder is terminated and releases the lock", async () => {
        const holder = withAdvisoryLock(REPO, "dispatch:main", {...fast, idleInTransactionSessionTimeoutMilliseconds: 200}, async (tx) => {
            await sleep(600); // idle in transaction, e.g. a hung call made while holding the lock
            await tx.query(sql`SELECT 1`);
        });
        await expect(holder).rejects.toThrow();
        await expect(withAdvisoryLock(REPO, "dispatch:main", fast, async () => "ran")).resolves.toBe("ran");
    });

    it("cancels a statement that runs past the transaction's statement timeout", async () => {
        await expect(withAdvisoryLock(REPO, "dispatch:main", {...fast, statementTimeoutMilliseconds: 200},
            (tx) => tx.query(sql`SELECT pg_sleep(1)`))).rejects.toMatchObject({code: "57014"});
    });

    it("limits stay local to the transaction", async () => {
        await withAdvisoryLock(REPO, "dispatch:main", {...fast, statementTimeoutMilliseconds: 1_234}, async (tx) => {
            expect((await tx.query(sql`SHOW statement_timeout`))[0].statement_timeout).toBe("1234ms");
        });
        // pooled connections fall back to the connection-level backstop
        expect((await db.query(sql`SHOW statement_timeout`))[0].statement_timeout).toBe("1min");
    });

    it("hooks-cache limits allow a long reload: the lock wait outlasts the dispatch limit and fits the statement limit", () => {
        expect(HOOKS_CACHE_LOCK_TIMEOUTS.lockTimeoutMilliseconds).toBeGreaterThan(DISPATCH_LOCK_TIMEOUTS.lockTimeoutMilliseconds);
        expect(HOOKS_CACHE_LOCK_TIMEOUTS.statementTimeoutMilliseconds).toBeGreaterThanOrEqual(HOOKS_CACHE_LOCK_TIMEOUTS.lockTimeoutMilliseconds);
        expect(HOOKS_CACHE_LOCK_TIMEOUTS.idleInTransactionSessionTimeoutMilliseconds).toBeGreaterThan(HOOKS_CACHE_LOCK_TIMEOUTS.lockTimeoutMilliseconds);
    });
});
