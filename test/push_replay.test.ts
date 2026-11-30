import {vi, describe, beforeEach, expect, it} from "vitest";
import {Logger} from "probot";
import {DEFAULT_REPLAY_CACHE_SIZE, PR_LOOKUP_SETTLE_MS, PushReplay, replayCacheSize} from "../src/push_replay.js";
import {GhaHook} from "../src/gha_loader.js";

const log = {info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn()} as unknown as Logger;

function hook(name: string, conds: Record<string, any>): GhaHook {
    return {
        hook_name: name,
        hook: "onPush",
        push_trigger_conditions: {branchMatchesAny: ["main"], ...conds},
    } as unknown as GhaHook;
}

function sha(n: number): string {
    return String(n).padStart(7, "0") + "a".repeat(33);
}

function entry(n: number, type = "push", login = "dev", timestamp?: string) {
    return {activity_type: type, before: sha(n + 1000), after: sha(n), actor: {login}, timestamp};
}

const OLD = new Date(Date.now() - 2 * PR_LOOKUP_SETTLE_MS).toISOString();

describe("PushReplay", () => {
    let request: any;
    let compare: any;
    let listPrs: any;
    let octokit: any;

    beforeEach(() => {
        vi.clearAllMocks();
        request = vi.fn();
        compare = vi.fn().mockResolvedValue({data: {files: [{filename: "a.txt"}], commits: [{commit: {message: "msg"}}]}});
        listPrs = vi.fn().mockResolvedValue({data: []});
        octokit = {request, rest: {repos: {compareCommitsWithBasehead: compare, listPullRequestsAssociatedWithCommit: listPrs}}};
    });

    it("reports how many of the recent pushes would have fired, with shas", async () => {
        request.mockResolvedValue({data: [1, 2, 3, 4, 5].map(n => entry(n, "push", n <= 3 ? "release-bot" : "dev"))});
        const out = await new PushReplay(log).replay(octokit, "example-org", "example-repo", "main",
            [hook("deploy", {pusherIsAny: ["release-bot"]})]);
        expect(out).toContain("`deploy` would have fired on 3 of 5 recent pushes");
        for (const n of [1, 2, 3]) {
            expect(out).toContain(sha(n).slice(0, 7));
        }
        expect(out).not.toContain(sha(4).slice(0, 7));
        expect(request).toHaveBeenCalledWith("GET /repos/{owner}/{repo}/activity",
            expect.objectContaining({owner: "example-org", repo: "example-repo", ref: "main", per_page: 100}));
        expect(compare).toHaveBeenCalledWith(expect.objectContaining({basehead: `${sha(1001)}...${sha(1)}`}));
    });

    it("includes force_push and excludes pr_merge entries", async () => {
        request.mockResolvedValue({data: [entry(1, "push"), entry(2, "force_push"), entry(3, "pr_merge"), entry(4, "branch_creation")]});
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("2 of 2");
        expect(compare).toHaveBeenCalledTimes(2);
    });

    it("excludes a push whose after is a PR merge commit", async () => {
        request.mockResolvedValue({data: [entry(1), entry(2)]});
        listPrs.mockImplementation(async ({commit_sha}: any) => ({
            data: commit_sha === sha(2) ? [{merged_at: "2026-01-01", merge_commit_sha: sha(2), base: {ref: "main"}}] : [],
        }));
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("1 of 1");
    });

    it("says there are no recent pushes when the activity list is empty", async () => {
        request.mockResolvedValue({data: []});
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("no recent pushes to main");
    });

    it("counts every push in M", async () => {
        request.mockResolvedValue({data: [1, 2, 3, 4, 5, 6, 7].map(n => entry(n))});
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["nobody"]})]);
        expect(out).toContain("0 of 7");
        expect(out).toContain("most common miss: ");
    });

    it("caps at 20 pushes and paginates only as far as needed", async () => {
        const page = (start: number) => ({data: Array.from({length: 100}, (_, i) => entry(start + i, i % 2 ? "push" : "pr_merge"))});
        request.mockResolvedValueOnce(page(1)).mockResolvedValueOnce(page(101)).mockResolvedValue(page(201));
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("20 of 20");
        expect(request).toHaveBeenCalledTimes(1);
    });

    it("skips pushes whose compare fails and notes them", async () => {
        request.mockResolvedValue({data: [entry(1), entry(2)]});
        compare.mockRejectedValueOnce(new Error("boom")).mockResolvedValue({data: {files: [], commits: []}});
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("1 of 1");
        expect(out).toContain("skipped: 1 (compare failed)");
    });

    it("reports replay unavailable when the activity API fails", async () => {
        request.mockRejectedValue(new Error("Not Found"));
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("replay unavailable: Not Found");
    });

    const linkTo = (after: string) => ({link: `<https://api.github.com/repos/o/r/activity?after=${after}>; rel="next"`});
    const pageOf = (start: number, type: string) => ({data: Array.from({length: 5}, (_, i) => entry(start + i, type)), headers: linkTo(`c${start}`)});

    it("follows the next cursor and sends it as after", async () => {
        request.mockResolvedValueOnce({data: [entry(1)], headers: linkTo("abc")}).mockResolvedValueOnce({data: [entry(2)]});
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("2 of 2");
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1][1]).toMatchObject({after: "abc"});
    });

    it("ignores a malformed link header", async () => {
        request.mockResolvedValue({data: [entry(1)], headers: {link: '<not a url>; rel="next"'}});
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("1 of 1");
        expect(request).toHaveBeenCalledTimes(1);
    });

    it("stops at 3 pages and on a repeated cursor", async () => {
        request.mockImplementation(async () => pageOf(1, "pr_merge"));
        await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(request).toHaveBeenCalledTimes(2);
        request.mockReset();
        let n = 0;
        request.mockImplementation(async () => pageOf(100 * ++n, "pr_merge"));
        await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(request).toHaveBeenCalledTimes(3);
    });

    it("keeps pushes collected when a later page fails", async () => {
        request.mockResolvedValueOnce({data: [entry(1)], headers: linkTo("abc")}).mockRejectedValueOnce(new Error("500"));
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("1 of 1");
    });

    it("reports unavailable on a non-array activity body", async () => {
        request.mockResolvedValue({data: {message: "x"}});
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("replay unavailable");
    });

    it("says no pushes could be evaluated when every compare fails", async () => {
        request.mockResolvedValue({data: [entry(1)]});
        compare.mockRejectedValue(new Error("boom"));
        const out = await new PushReplay(log).replay(octokit, "o", "r", "main", [hook("deploy", {pusherIsAny: ["dev"]})]);
        expect(out).toContain("no pushes could be evaluated");
        expect(out).not.toContain("0 of 0");
    });

    describe("push cache", () => {
        const deploy = [hook("deploy", {pusherIsAny: ["dev"]})];

        it("a second replay of the same settled pushes makes no PR or compare calls", async () => {
            request.mockResolvedValue({data: [entry(1, "push", "dev", OLD), entry(2, "push", "dev", OLD)]});
            const replay = new PushReplay(log);
            const first = await replay.replay(octokit, "o", "r", "main", deploy);
            expect(compare).toHaveBeenCalledTimes(2);
            expect(listPrs).toHaveBeenCalledTimes(2);
            const second = await replay.replay(octokit, "o", "r", "main", deploy);
            expect(second).toBe(first);
            expect(compare).toHaveBeenCalledTimes(2);
            expect(listPrs).toHaveBeenCalledTimes(2);
            expect(request).toHaveBeenCalledTimes(2);
        });

        it("caches a PR merge verdict, even for a recent push", async () => {
            request.mockResolvedValue({data: [entry(1, "push", "dev", new Date().toISOString())]});
            listPrs.mockResolvedValue({data: [{merged_at: "2026-01-01", merge_commit_sha: sha(1), base: {ref: "main"}}]});
            const replay = new PushReplay(log);
            await replay.replay(octokit, "o", "r", "main", deploy);
            await replay.replay(octokit, "o", "r", "main", deploy);
            expect(listPrs).toHaveBeenCalledTimes(1);
            expect(compare).not.toHaveBeenCalled();
        });

        it("looks a recent or undated non-merge push up again, since its PR link may still be catching up", async () => {
            request.mockResolvedValue({data: [entry(1, "push", "dev", new Date().toISOString()), entry(2)]});
            const replay = new PushReplay(log);
            await replay.replay(octokit, "o", "r", "main", deploy);
            await replay.replay(octokit, "o", "r", "main", deploy);
            expect(listPrs).toHaveBeenCalledTimes(4);
            expect(compare).toHaveBeenCalledTimes(4);
        });

        it("does not cache a failed PR lookup or a failed compare", async () => {
            request.mockResolvedValue({data: [entry(1, "push", "dev", OLD), entry(2, "push", "dev", OLD)]});
            listPrs.mockRejectedValueOnce(new Error("502")).mockResolvedValue({data: []});
            compare.mockRejectedValueOnce(new Error("boom")).mockResolvedValue({data: {files: [], commits: []}});
            const replay = new PushReplay(log);
            const first = await replay.replay(octokit, "o", "r", "main", deploy);
            expect(first).toContain("skipped: 1 (compare failed)");
            const second = await replay.replay(octokit, "o", "r", "main", deploy);
            expect(second).toContain("2 of 2");
            expect(listPrs).toHaveBeenCalledTimes(4);
        });

        it("keys by repo and branch", async () => {
            request.mockResolvedValue({data: [entry(1, "push", "dev", OLD)]});
            const replay = new PushReplay(log);
            await replay.replay(octokit, "o", "r", "main", deploy);
            await replay.replay(octokit, "o", "other", "main", deploy);
            await replay.replay(octokit, "o", "r", "release", [hook("deploy", {branchMatchesAny: ["release"], pusherIsAny: ["dev"]})]);
            expect(compare).toHaveBeenCalledTimes(3);
        });

        it("evicts the least recently used push beyond its size, and size 0 disables it", async () => {
            const replay = new PushReplay(log, 1);
            request.mockResolvedValue({data: [entry(1, "push", "dev", OLD), entry(2, "push", "dev", OLD)]});
            await replay.replay(octokit, "o", "r", "main", deploy);
            await replay.replay(octokit, "o", "r", "main", deploy);
            // both pushes miss every time: each one evicts the other
            expect(compare).toHaveBeenCalledTimes(4);
            const disabled = new PushReplay(log, 0);
            request.mockResolvedValue({data: [entry(3, "push", "dev", OLD)]});
            await disabled.replay(octokit, "o", "r", "main", deploy);
            await disabled.replay(octokit, "o", "r", "main", deploy);
            expect(compare).toHaveBeenCalledTimes(6);
        });

        it("reads its size from ONPUSH_REPLAY_CACHE_SIZE", () => {
            expect(replayCacheSize({})).toBe(DEFAULT_REPLAY_CACHE_SIZE);
            expect(replayCacheSize({ONPUSH_REPLAY_CACHE_SIZE: "0"})).toBe(0);
            expect(replayCacheSize({ONPUSH_REPLAY_CACHE_SIZE: "50"})).toBe(50);
            expect(replayCacheSize({ONPUSH_REPLAY_CACHE_SIZE: "-1"})).toBe(DEFAULT_REPLAY_CACHE_SIZE);
            expect(replayCacheSize({ONPUSH_REPLAY_CACHE_SIZE: "lots"})).toBe(DEFAULT_REPLAY_CACHE_SIZE);
        });
    });
});
