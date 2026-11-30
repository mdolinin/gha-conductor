import {vi, describe, beforeEach, expect, it} from "vitest";
import {DirectPush} from "../src/direct_push.js";
import {GhaHook} from "../src/gha_loader.js";
import {Logger} from "probot";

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

// test/setup.ts stubs findCandidateHooks globally; this file tests the real implementation.
vi.mocked(DirectPush.prototype.findCandidateHooks).mockRestore();

const logMock = {info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn()};
const log = logMock as unknown as Logger;
const ZEROS = "0".repeat(40);

function row(over: Record<string, unknown> = {}) {
    return {
        branch: "main",
        destination_branch_matcher: "main",
        hook_name: "hook",
        pipeline_name: "ci-pipeline",
        pipeline_params: {},
        shared_params: {},
        repo_full_name: "org/example-app",
        pipeline_unique_prefix: "p1",
        file_changes_matcher: "src/**",
        hook: "onBranchMerge",
        direct_push_pushers: ["release-bot"],
        direct_push_message_matchers: null,
        ...over,
    };
}

function hook(over: Partial<GhaHook> = {}): GhaHook {
    return {
        branch: "main",
        destination_branch_matcher: "main",
        hook_name: "hook",
        pipeline_name: "ci-pipeline",
        pipeline_params: {},
        shared_params: {},
        repo_full_name: "org/example-app",
        pipeline_unique_prefix: "p1",
        file_changes_matcher: "src/**",
        hook: "onBranchMerge",
        ...over,
    } as GhaHook;
}

beforeEach(() => {
    vi.clearAllMocks();
    findMock.mockImplementation(() => ({all: findAllMock}));
});

describe("findCandidateHooks", () => {
    it("requires exact pusher", async () => {
        findAllMock.mockResolvedValue([row({direct_push_pushers: ["release-bot", "other[bot]"]})]);
        const dp = new DirectPush(log);
        expect((await dp.findCandidateHooks("org/example-app", "main", "release-bot")).get("p1")).toHaveLength(1);
        expect((await dp.findCandidateHooks("org/example-app", "main", "Release-Bot")).size).toBe(0);
        expect((await dp.findCandidateHooks("org/example-app", "main", "release-bot[bot]")).size).toBe(0);
        expect((await dp.findCandidateHooks("org/example-app", "main", "other[bot]")).size).toBe(1);
        expect(findMock).toHaveBeenCalledWith({
            repo_full_name: "org/example-app", branch: "main", hook: "onBranchMerge", destination_branch_matcher: "main",
        });
    });

    it("ignores hooks without directPush", async () => {
        findAllMock.mockResolvedValue([row({direct_push_pushers: null})]);
        const res = await new DirectPush(log).findCandidateHooks("org/example-app", "main", "release-bot");
        expect(res.size).toBe(0);
    });

    it("drops null and empty array elements and omits lists that end up empty", async () => {
        findAllMock.mockResolvedValue([
            row({direct_push_pushers: [null, "", "release-bot"], direct_push_message_matchers: [null, ""]}),
            row({pipeline_unique_prefix: "p2", direct_push_message_matchers: ["[release]", null]}),
        ]);
        const res = await new DirectPush(log).findCandidateHooks("org/example-app", "main", "release-bot");
        const [h1] = res.get("p1")!;
        expect(h1.direct_push_pushers).toEqual(["release-bot"]);
        expect(h1).not.toHaveProperty("direct_push_message_matchers");
        expect(res.get("p2")![0].direct_push_message_matchers).toEqual(["[release]"]);
    });

    it("groups by pipeline_unique_prefix", async () => {
        findAllMock.mockResolvedValue([
            row({file_changes_matcher: "a/**"}), row({file_changes_matcher: "b/**"}), row({pipeline_unique_prefix: "p2"}),
        ]);
        const res = await new DirectPush(log).findCandidateHooks("org/example-app", "main", "release-bot");
        expect(res.get("p1")).toHaveLength(2);
        expect(res.get("p2")).toHaveLength(1);
    });
});

describe("filter", () => {
    const dp = new DirectPush(log);

    it("marker in 2nd of 3 commits matches", () => {
        const h = hook({direct_push_message_matchers: ["[release]"]});
        const res = dp.filter(new Map([["p1", [h]]]), ["src/a.ts"], ["one", "do [release] now", "three"]);
        expect([...res]).toEqual([h]);
    });

    it("missing marker drops hook (case-sensitive)", () => {
        const h = hook({direct_push_message_matchers: ["[release]"]});
        expect(dp.filter(new Map([["p1", [h]]]), ["src/a.ts"], ["one", "[Release]"]).size).toBe(0);
    });

    it("hook without message matchers needs no marker", () => {
        const h = hook();
        expect(dp.filter(new Map([["p1", [h]]]), ["src/a.ts"], []).size).toBe(1);
    });

    it("several globs of one hook yield one hook", () => {
        const h1 = hook({file_changes_matcher: "src/**"});
        const h2 = hook({file_changes_matcher: "lib/**"});
        const res = dp.filter(new Map([["p1", [h1, h2]]]), ["src/a.ts", "lib/b.ts"], []);
        expect(res.size).toBe(1);
    });

    it("two hooks yield two", () => {
        const h1 = hook();
        const h2 = hook({pipeline_unique_prefix: "p2"});
        const res = dp.filter(new Map([["p1", [h1]], ["p2", [h2]]]), ["src/a.ts"], []);
        expect(res.size).toBe(2);
    });
});

describe("isPullRequestMerge", () => {
    const octo = (impl: any) => ({rest: {repos: {listPullRequestsAssociatedWithCommit: impl}}}) as any;
    const dp = new DirectPush(log);

    it("merged PR with same merge sha and base is a merge", async () => {
        const o = octo(vi.fn().mockResolvedValue({data: [{merged_at: "2026-01-01", merge_commit_sha: "abc", base: {ref: "main"}}]}));
        expect(await dp.isPullRequestMerge(o, "org", "example-app", "abc", "main")).toBe(true);
        expect(o.rest.repos.listPullRequestsAssociatedWithCommit).toHaveBeenCalledWith({owner: "org", repo: "example-app", commit_sha: "abc"});
    });

    it("open PR containing sha is not a merge", async () => {
        const o = octo(vi.fn().mockResolvedValue({data: [{merged_at: null, merge_commit_sha: "abc", base: {ref: "main"}}]}));
        expect(await dp.isPullRequestMerge(o, "org", "example-app", "abc", "main")).toBe(false);
    });

    it("different merge sha or base is not a merge", async () => {
        const o = octo(vi.fn().mockResolvedValue({data: [
            {merged_at: "x", merge_commit_sha: "other", base: {ref: "main"}},
            {merged_at: "x", merge_commit_sha: "abc", base: {ref: "dev"}},
        ]}));
        expect(await dp.isPullRequestMerge(o, "org", "example-app", "abc", "main")).toBe(false);
    });

    it("API error is treated as merge", async () => {
        const o = octo(vi.fn().mockRejectedValue(new Error("boom")));
        expect(await dp.isPullRequestMerge(o, "org", "example-app", "abc", "main")).toBe(true);
        expect(logMock.warn).toHaveBeenCalled();
    });

    it("pullRequestMergeStatus tells an API error apart from a non-merge", async () => {
        const failing = octo(vi.fn().mockRejectedValue(new Error("boom")));
        expect(await dp.pullRequestMergeStatus(failing, "org", "example-app", "abc", "main")).toBeUndefined();
        const none = octo(vi.fn().mockResolvedValue({data: []}));
        expect(await dp.pullRequestMergeStatus(none, "org", "example-app", "abc", "main")).toBe(false);
    });
});

describe("collectChanges", () => {
    const dp = new DirectPush(log);
    const payloadCommit = (i: number) => ({
        id: `c${i}`, message: `msg ${i}`, added: [`a${i}.ts`], modified: ["shared.ts"], removed: [],
    });
    const mkPayload = (over: Record<string, unknown> = {}) => ({
        before: "b".repeat(40), after: "a".repeat(40), forced: false,
        commits: [payloadCommit(1), payloadCommit(2)], ...over,
    }) as any;
    const octo = (compare: any) => ({rest: {repos: {compareCommitsWithBasehead: compare}}}) as any;
    const compareOk = () => vi.fn().mockResolvedValue({data: {
        files: [{filename: "x.ts"}, {filename: "y.ts"}], commits: [{commit: {message: "m1"}}, {commit: {message: "m2"}}],
    }});

    it("uses payload for few commits", async () => {
        const compare = compareOk();
        const res = await dp.collectChanges(octo(compare), "org", "example-app", mkPayload());
        expect(compare).not.toHaveBeenCalled();
        expect(res.files.sort()).toEqual(["a1.ts", "a2.ts", "shared.ts"]);
        expect(res.messages).toEqual(["msg 1", "msg 2"]);
    });

    it("20 commits use compare", async () => {
        const compare = compareOk();
        const commits = Array.from({length: 20}, (_, i) => payloadCommit(i));
        const res = await dp.collectChanges(octo(compare), "org", "example-app", mkPayload({commits}));
        expect(compare).toHaveBeenCalledWith({
            owner: "org", repo: "example-app", basehead: `${"b".repeat(40)}...${"a".repeat(40)}`, per_page: 100, page: 1,
        });
        expect(res).toEqual({files: ["x.ts", "y.ts"], messages: ["m1", "m2"]});
    });

    it("forced push uses compare", async () => {
        const compare = compareOk();
        const res = await dp.collectChanges(octo(compare), "org", "example-app", mkPayload({forced: true}));
        expect(compare).toHaveBeenCalled();
        expect(res.files).toEqual(["x.ts", "y.ts"]);
    });

    it("new branch (before all zeros) forced uses payload", async () => {
        const compare = compareOk();
        const res = await dp.collectChanges(octo(compare), "org", "example-app", mkPayload({forced: true, before: ZEROS}));
        expect(compare).not.toHaveBeenCalled();
        expect(res.files).toContain("a1.ts");
    });

    it("pages by commits and collects messages from every page", async () => {
        const files1 = Array.from({length: 100}, (_, i) => ({filename: `f${i}`}));
        const commits1 = Array.from({length: 100}, (_, i) => ({commit: {message: `c${i}`}}));
        const compare = vi.fn()
            .mockResolvedValueOnce({data: {files: files1, commits: commits1}})
            .mockResolvedValueOnce({data: {commits: [{commit: {message: "[release] late"}}]}});
        const res = await dp.collectChanges(octo(compare), "org", "example-app", mkPayload({forced: true}));
        expect(compare).toHaveBeenCalledTimes(2);
        expect(compare.mock.calls[1][0].page).toBe(2);
        expect(res.files).toHaveLength(100);
        expect(res.messages).toHaveLength(101);
        expect(res.messages).toContain("[release] late");
    });

    it("stops after a full page followed by an empty page", async () => {
        const commits1 = Array.from({length: 100}, (_, i) => ({commit: {message: `c${i}`}}));
        const compare = vi.fn()
            .mockResolvedValueOnce({data: {files: [{filename: "a"}], commits: commits1}})
            .mockResolvedValueOnce({data: {commits: []}});
        const res = await dp.collectChanges(octo(compare), "org", "example-app", mkPayload({forced: true}));
        expect(compare).toHaveBeenCalledTimes(2);
        expect(res.messages).toHaveLength(100);
    });

    it("warns when 300 files may be truncated", async () => {
        const files = Array.from({length: 300}, (_, i) => ({filename: `f${i}`}));
        const compare = vi.fn().mockResolvedValue({data: {files, commits: [{commit: {message: "m"}}]}});
        await dp.collectChanges(octo(compare), "org", "example-app", mkPayload({forced: true}));
        expect(logMock.warn).toHaveBeenCalled();
    });

    it("20 commits on a new branch use payload", async () => {
        const compare = compareOk();
        const commits = Array.from({length: 20}, (_, i) => payloadCommit(i));
        const res = await dp.collectChanges(octo(compare), "org", "example-app", mkPayload({commits, before: ZEROS}));
        expect(compare).not.toHaveBeenCalled();
        expect(res.messages).toHaveLength(20);
    });

    it("compare failure falls back to payload", async () => {
        const compare = vi.fn().mockRejectedValue(new Error("boom"));
        const res = await dp.collectChanges(octo(compare), "org", "example-app", mkPayload({forced: true}));
        expect(logMock.warn).toHaveBeenCalled();
        expect(res.files.sort()).toEqual(["a1.ts", "a2.ts", "shared.ts"]);
        expect(res.messages).toEqual(["msg 1", "msg 2"]);
    });
});

describe("dropNewerThanBefore", () => {
    const dp = new DirectPush(log);
    const BEFORE = "b".repeat(40);
    const AFTER = "a".repeat(40);
    const CACHED = "c".repeat(40);
    const octo = (compare: any) => ({rest: {repos: {compareCommitsWithBasehead: compare}}}) as any;
    const candidates = (...hooks: GhaHook[]) => {
        const m = new Map<string, GhaHook[]>();
        for (const h of hooks) {
            m.set(h.pipeline_unique_prefix, [...(m.get(h.pipeline_unique_prefix) ?? []), h]);
        }
        return m;
    };

    it("drops candidates cached at after without an API call", async () => {
        const compare = vi.fn();
        const res = await dp.dropNewerThanBefore(octo(compare), "org", "example-app", candidates(hook({branch_head_sha: AFTER})), BEFORE, AFTER);
        expect(res.size).toBe(0);
        expect(compare).not.toHaveBeenCalled();
        expect(logMock.warn).toHaveBeenCalled();
    });

    it("keeps candidates when cached sha is identical to before", async () => {
        const compare = vi.fn().mockResolvedValue({data: {status: "identical"}});
        const h = hook({branch_head_sha: CACHED});
        const res = await dp.dropNewerThanBefore(octo(compare), "org", "example-app", candidates(h), BEFORE, AFTER);
        expect([...res.get("p1")!]).toEqual([h]);
        expect(compare).toHaveBeenCalledWith({owner: "org", repo: "example-app", basehead: `${CACHED}...${BEFORE}`, per_page: 1});
    });

    it("keeps candidates when before is ahead of the cached sha", async () => {
        const compare = vi.fn().mockResolvedValue({data: {status: "ahead"}});
        const res = await dp.dropNewerThanBefore(octo(compare), "org", "example-app", candidates(hook({branch_head_sha: CACHED})), BEFORE, AFTER);
        expect(res.get("p1")).toHaveLength(1);
    });

    it("drops candidates when before is behind the cached sha", async () => {
        const compare = vi.fn().mockResolvedValue({data: {status: "behind"}});
        const res = await dp.dropNewerThanBefore(octo(compare), "org", "example-app", candidates(hook({branch_head_sha: CACHED})), BEFORE, AFTER);
        expect(res.size).toBe(0);
        expect(logMock.warn).toHaveBeenCalled();
    });

    it("drops candidates when before and the cached sha diverged", async () => {
        const compare = vi.fn().mockResolvedValue({data: {status: "diverged"}});
        const res = await dp.dropNewerThanBefore(octo(compare), "org", "example-app", candidates(hook({branch_head_sha: CACHED})), BEFORE, AFTER);
        expect(res.size).toBe(0);
        expect(logMock.warn).toHaveBeenCalled();
    });

    it("drops candidates when the compare call fails (fail closed)", async () => {
        const compare = vi.fn().mockRejectedValue(new Error("boom"));
        const res = await dp.dropNewerThanBefore(octo(compare), "org", "example-app", candidates(hook({branch_head_sha: CACHED})), BEFORE, AFTER);
        expect(res.size).toBe(0);
        expect(logMock.warn).toHaveBeenCalled();
    });

    it("accepts legacy rows without branch_head_sha with a warning", async () => {
        const compare = vi.fn();
        const res = await dp.dropNewerThanBefore(octo(compare), "org", "example-app", candidates(hook({branch_head_sha: undefined})), BEFORE, AFTER);
        expect(res.get("p1")).toHaveLength(1);
        expect(compare).not.toHaveBeenCalled();
        expect(logMock.warn).toHaveBeenCalled();
    });

    it("drops every candidate when before is all zeros", async () => {
        const compare = vi.fn();
        const res = await dp.dropNewerThanBefore(octo(compare), "org", "example-app",
            candidates(hook({branch_head_sha: CACHED}), hook({pipeline_unique_prefix: "p2", branch_head_sha: undefined})), ZEROS, AFTER);
        expect(res.size).toBe(0);
        expect(compare).not.toHaveBeenCalled();
    });

    it("compares each distinct cached sha once and drops only its candidates", async () => {
        const other = "d".repeat(40);
        const compare = vi.fn().mockImplementation(async ({basehead}: { basehead: string }) =>
            ({data: {status: basehead.startsWith(CACHED) ? "ahead" : "behind"}}));
        const keep1 = hook({branch_head_sha: CACHED, file_changes_matcher: "a/**"});
        const keep2 = hook({branch_head_sha: CACHED, file_changes_matcher: "b/**"});
        const dropped = hook({pipeline_unique_prefix: "p2", branch_head_sha: other});
        const res = await dp.dropNewerThanBefore(octo(compare), "org", "example-app", candidates(keep1, keep2, dropped), BEFORE, AFTER);
        expect(compare).toHaveBeenCalledTimes(2);
        expect(res.get("p1")).toEqual([keep1, keep2]);
        expect(res.has("p2")).toBe(false);
    });
});

describe("sleep", () => {
    it("waits the given milliseconds", async () => {
        vi.useFakeTimers();
        try {
            let done = false;
            const p = new DirectPush(log).sleep(3000).then(() => { done = true; });
            await vi.advanceTimersByTimeAsync(2999);
            expect(done).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            await p;
            expect(done).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("touchesHookFiles", () => {
    const dp = new DirectPush(log);
    it("is true only when a candidate's hooks file is among the changed files", () => {
        const c = new Map([["p1", [hook({path_to_gha_yaml: "apps/x/.gha.yaml"})]]]);
        expect(dp.touchesHookFiles(c, ["apps/x/src/a.ts", "apps/x/.gha.yaml"])).toBe(true);
        expect(dp.touchesHookFiles(c, ["apps/x/src/a.ts", "apps/y/.gha.yaml"])).toBe(false);
        expect(dp.touchesHookFiles(new Map([["p1", [hook()]]]), ["apps/x/.gha.yaml"])).toBe(false);
    });
});
