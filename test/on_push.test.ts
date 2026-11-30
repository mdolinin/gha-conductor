import {vi, describe, beforeEach, expect, it} from "vitest";
import {Logger} from "probot";
import {OnPush, PushCandidate} from "../src/on_push.js";
import {GhaHook} from "../src/gha_loader.js";

const findAllMock = vi.fn();
const findMock = vi.fn().mockImplementation(() => ({all: findAllMock}));

vi.mock('../src/db/database', async (importOriginal) => {
    const mod = await importOriginal();
    return {
        // @ts-ignore
        ...mod,
        default: {},
        gha_hooks: vi.fn(() => ({find: findMock})),
    }
});

// test/setup.ts stubs the DB lookups globally; this file tests the real implementation.
vi.mocked(OnPush.prototype.findTrustedHooks).mockRestore();
vi.mocked(OnPush.prototype.hasHooksForBranch).mockRestore();

const logMock = {info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn()};
const log = logMock as unknown as Logger;

function row(over: Record<string, unknown> = {}) {
    return {
        branch: "main",
        destination_branch_matcher: "",
        hook_name: "deploy",
        pipeline_name: "ci-pipeline",
        pipeline_params: {},
        shared_params: {},
        repo_full_name: "org/example-app",
        pipeline_unique_prefix: "p1",
        file_changes_matcher: "",
        hook: "onPush",
        push_trigger_conditions: {branchMatchesAny: ["main"], pusherIsAny: ["release-bot"]},
        ...over,
    };
}

function hook(over: Partial<GhaHook> = {}): GhaHook {
    return {
        branch: "main",
        destination_branch_matcher: "",
        hook_name: "deploy",
        pipeline_name: "ci-pipeline",
        pipeline_params: {},
        shared_params: {},
        repo_full_name: "org/example-app",
        pipeline_unique_prefix: "p1",
        file_changes_matcher: "",
        hook: "onPush",
        push_trigger_conditions: {branchMatchesAny: ["main"], pusherIsAny: ["release-bot"]},
        ...over,
    } as GhaHook;
}

const facts = {branch: "main", pusher: "release-bot", files: ["a.ts"], messages: ["msg"]};

describe("OnPush", () => {
    let onPush: OnPush;
    beforeEach(() => {
        vi.clearAllMocks();
        findMock.mockImplementation(() => ({all: findAllMock}));
        onPush = new OnPush(log);
    });

    describe("findTrustedHooks", () => {
        it("queries onPush rows of the default branch and maps them", async () => {
            findAllMock.mockResolvedValue([row(), row({hook_name: "other", pipeline_unique_prefix: "p2"})]);
            const hooks = await onPush.findTrustedHooks("org/example-app", "main");
            expect(findMock).toHaveBeenCalledWith({repo_full_name: "org/example-app", branch: "main", hook: "onPush"});
            expect(hooks.map(h => h.hook_name)).toEqual(["deploy", "other"]);
            expect(hooks[0].push_trigger_conditions).toEqual({branchMatchesAny: ["main"], pusherIsAny: ["release-bot"]});
        });

        it("skips rows without push_trigger_conditions with a warning", async () => {
            findAllMock.mockResolvedValue([row({push_trigger_conditions: null}), row({hook_name: "ok", pipeline_unique_prefix: "p2"})]);
            const hooks = await onPush.findTrustedHooks("org/example-app", "main");
            expect(hooks.map(h => h.hook_name)).toEqual(["ok"]);
            expect(logMock.warn).toHaveBeenCalled();
        });
    });

    describe("evaluate", () => {
        it("fires matching candidates and skips the others with reasons", () => {
            const candidates: PushCandidate[] = [
                {hook: hook(), config: "trusted"},
                {hook: hook({hook_name: "nope", pipeline_unique_prefix: "p2",
                    push_trigger_conditions: {branchMatchesAny: ["main"], pusherIsAny: ["someone"]}}), config: "trusted"},
            ];
            const ev = onPush.evaluate(candidates, facts);
            expect(ev.fired.map(f => f.candidate.hook.hook_name)).toEqual(["deploy"]);
            expect(ev.fired[0].reason).toContain("pusher release-bot");
            expect(ev.skipped.map(f => f.candidate.hook.hook_name)).toEqual(["nope"]);
            expect(ev.skipped[0].reason).toContain("pusherIsAny");
        });

        it("skips a candidate without conditions", () => {
            const ev = onPush.evaluate([{hook: hook({push_trigger_conditions: undefined}), config: "trusted"}], facts);
            expect(ev.fired).toEqual([]);
            expect(ev.skipped).toHaveLength(1);
            expect(ev.skipped[0].reason).toMatch(/no trigger conditions/);
        });

        it("dedupes by prefix and config, keeping the first", () => {
            const ev = onPush.evaluate([
                {hook: hook({hook_name: "first"}), config: "trusted"},
                {hook: hook({hook_name: "second"}), config: "trusted"},
                {hook: hook({hook_name: "draft-one"}), config: "draft"},
            ], facts);
            expect(ev.fired.map(f => f.candidate.hook.hook_name)).toEqual(["first", "draft-one"]);
            expect(ev.skipped).toEqual([]);
        });

        it("drops a duplicate that would have been skipped", () => {
            const ev = onPush.evaluate([
                {hook: hook({hook_name: "first"}), config: "trusted"},
                {hook: hook({hook_name: "dup", push_trigger_conditions: {branchMatchesAny: ["dev"]}}), config: "trusted"},
            ], facts);
            expect(ev.fired.map(f => f.candidate.hook.hook_name)).toEqual(["first"]);
            expect(ev.skipped).toEqual([]);
        });
    });

    describe("formatReasons", () => {
        const ev = {
            fired: [{candidate: {hook: hook(), config: "trusted" as const}, reason: "pusher release-bot"}],
            skipped: [{candidate: {hook: hook({hook_name: "nope"}), config: "trusted" as const}, reason: "pusherIsAny: missed"}],
        };

        it("lists names and reasons", () => {
            const text = onPush.formatReasons(ev, "trusted");
            expect(text).toContain("deploy");
            expect(text).toContain("pusher release-bot");
            expect(text).toContain("nope");
            expect(text).toContain("pusherIsAny: missed");
            expect(text).not.toContain("unmerged");
        });

        it("states unmerged config for draft", () => {
            expect(onPush.formatReasons(ev, "draft").split("\n")[0]).toContain("unmerged");
        });

        it("omits an empty list's heading", () => {
            const text = onPush.formatReasons({fired: [], skipped: ev.skipped}, "trusted");
            expect(text).not.toContain("Triggered");
            expect(text).toContain("Not triggered");
        });
    });
});
