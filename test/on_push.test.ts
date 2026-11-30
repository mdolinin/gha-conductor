import {vi, describe, beforeEach, expect, it} from "vitest";
import {Logger} from "probot";
import {OnPush, PushCandidate} from "../src/on_push.js";
import {GhaHook, GhaLoader} from "../src/gha_loader.js";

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

    describe("buildDraftCandidates", () => {
        const PATH = "apps/example-app/.gha.yaml";
        const AFTER = "2".repeat(40);
        const urlOf = (path: string) => `https://api.github.com/repos/org/example-app/contents/${path}?ref=${AFTER}`;
        const draftYaml = (branches = ["agent/*"], command = "make draft") => `
moduleName: example-app
teamNamespace: platform

onPullRequest:
  - name: pr-ci
    pipelineRef:
      name: ci
    pipelineRunValues:
      params: {}
    triggerConditions:
      fileChangesMatchAny:
        - "apps/example-app/**"

onPush:
  - name: agent-ci
    pipelineRef:
      name: deploy
      ref: release
    pipelineRunValues:
      params:
        COMMAND: ${command}
    triggerConditions:
      branchMatchesAny:
${branches.map(b => `        - "${b}"`).join("\n")}
      pusherIsAny:
        - agent-bot
`;
        const fakeOctokit = (files: Record<string, unknown>[], contents: Record<string, string>) => ({
            rest: {repos: {compareCommitsWithBasehead: vi.fn().mockResolvedValue({data: {files}})}},
            request: vi.fn(async (url: string) => {
                if (!(url in contents)) {
                    throw new Error(`404 ${url}`);
                }
                return {data: {content: Buffer.from(contents[url]).toString("base64")}, status: 200};
            }),
        });
        const entry = (filename: string, status: string, extra: Record<string, unknown> = {}) =>
            ({filename, status, contents_url: urlOf(filename), ...extra});
        const build = (octokit: ReturnType<typeof fakeOctokit>, branch = "agent/x") =>
            // @ts-ignore a partial octokit
            onPush.buildDraftCandidates(octokit, "org", "example-app", "main", branch, AFTER, ".gha.yaml", new GhaLoader(log));

        beforeEach(() => {
            // no other hooks use the same pipeline prefix
            findAllMock.mockResolvedValue([]);
        });

        it("parses the onPush hooks of an edited hooks file as drafts of the pushed branch", async () => {
            const octokit = fakeOctokit([entry(PATH, "modified"), entry("apps/example-app/src/main.ts", "modified")],
                {[urlOf(PATH)]: draftYaml()});
            const result = await build(octokit);
            expect(octokit.rest.repos.compareCommitsWithBasehead).toHaveBeenCalledWith(
                expect.objectContaining({owner: "org", repo: "example-app", basehead: `main...${AFTER}`}));
            expect(result.annotations).toEqual([]);
            expect([...result.overriddenPaths]).toEqual([PATH]);
            expect(result.drafts).toHaveLength(1);
            expect(result.drafts[0]).toMatchObject({
                repo_full_name: "org/example-app",
                branch: "agent/x",
                hook: "onPush",
                hook_name: "agent-ci",
                path_to_gha_yaml: PATH,
                pipeline_unique_prefix: "platform-example-app-agent-ci",
                pipeline_params: {COMMAND: "make draft"},
                push_trigger_conditions: {branchMatchesAny: ["agent/*"], pusherIsAny: ["agent-bot"]},
            });
        });

        it("a removed hooks file is overridden and yields no drafts", async () => {
            const octokit = fakeOctokit([entry(PATH, "removed")], {});
            const result = await build(octokit);
            expect([...result.overriddenPaths]).toEqual([PATH]);
            expect(result.drafts).toEqual([]);
            expect(result.annotations).toEqual([]);
            expect(octokit.request).not.toHaveBeenCalled();
        });

        it("a renamed hooks file overrides the old path and its new path's hooks become drafts", async () => {
            const newPath = "apps/renamed-app/.gha.yaml";
            const octokit = fakeOctokit([entry(newPath, "renamed", {previous_filename: PATH})], {[urlOf(newPath)]: draftYaml()});
            const result = await build(octokit);
            expect([...result.overriddenPaths].sort()).toEqual([newPath, PATH].sort());
            expect(result.annotations).toEqual([]);
            expect(result.drafts.map(d => d.path_to_gha_yaml)).toEqual([newPath]);
        });

        it("a schema error yields an annotation and no drafts", async () => {
            const broken = draftYaml().replace("      pusherIsAny:", "      unknownKey: [abc]\n      pusherIsAny:");
            const octokit = fakeOctokit([entry(PATH, "modified")], {[urlOf(PATH)]: broken});
            const result = await build(octokit);
            expect(result.annotations.length).toBeGreaterThan(0);
            expect(result.annotations.every(a => a.path === PATH && a.annotation_level === "failure")).toBe(true);
            expect(result.drafts).toEqual([]);
            expect([...result.overriddenPaths]).toEqual([PATH]);
        });

        it("a YAML syntax error yields an annotation and no drafts", async () => {
            const octokit = fakeOctokit([entry(PATH, "modified")], {[urlOf(PATH)]: "moduleName: [unclosed\nteamNamespace: x\n"});
            const result = await build(octokit);
            expect(result.annotations.length).toBeGreaterThan(0);
            expect(result.annotations[0]).toMatchObject({path: PATH, annotation_level: "failure"});
            expect(result.drafts).toEqual([]);
            expect([...result.overriddenPaths]).toEqual([PATH]);
        });

        it("any invalid hooks file stops every draft of the push", async () => {
            const other = "apps/other-app/.gha.yaml";
            const octokit = fakeOctokit([entry(PATH, "modified"), entry(other, "added")],
                {[urlOf(PATH)]: draftYaml(), [urlOf(other)]: "moduleName: [unclosed\n"});
            const result = await build(octokit);
            expect(result.annotations.map(a => a.path)).toContain(other);
            expect(result.drafts).toEqual([]);
            expect([...result.overriddenPaths].sort()).toEqual([other, PATH].sort());
        });

        it("a hooks file that can't be fetched is overridden, annotated and yields no drafts", async () => {
            const octokit = fakeOctokit([entry(PATH, "modified")], {});
            const result = await build(octokit);
            expect([...result.overriddenPaths]).toEqual([PATH]);
            expect(result.annotations).toEqual([expect.objectContaining({path: PATH, annotation_level: "failure"})]);
            expect(result.drafts).toEqual([]);
        });

        it("ignores changed files that aren't hooks files", async () => {
            const octokit = fakeOctokit([entry("apps/example-app/src/main.ts", "modified")], {});
            const result = await build(octokit);
            expect(result).toEqual({drafts: [], overriddenPaths: new Set(), annotations: []});
            expect(octokit.request).not.toHaveBeenCalled();
        });

        it("never builds drafts for the default branch", async () => {
            const octokit = fakeOctokit([entry(PATH, "modified")], {[urlOf(PATH)]: draftYaml()});
            const result = await build(octokit, "main");
            expect(result).toEqual({drafts: [], overriddenPaths: new Set(), annotations: []});
            expect(octokit.rest.repos.compareCommitsWithBasehead).not.toHaveBeenCalled();
        });

        it("warns when the compare may be truncated at 300 files", async () => {
            const many = Array.from({length: 300}, (_, i) => entry(`apps/example-app/src/f${i}.ts`, "modified"));
            const octokit = fakeOctokit([...many.slice(0, 299), entry(PATH, "modified")], {[urlOf(PATH)]: draftYaml()});
            const result = await build(octokit);
            expect(result.drafts).toHaveLength(1);
            const [message] = logMock.warn.mock.calls[0];
            expect(message).toContain("300");
            expect(message).toContain("agent/x");
            expect(message).toContain("trusted version");
        });

        it("does not warn about truncation for a short compare", async () => {
            const octokit = fakeOctokit([entry(PATH, "modified")], {[urlOf(PATH)]: draftYaml()});
            await build(octokit);
            expect(logMock.warn).not.toHaveBeenCalled();
        });

        it("two changed hooks files declaring the same pipeline prefix are annotated and yield no drafts", async () => {
            const other = "apps/copy-app/.gha.yaml";
            const octokit = fakeOctokit([entry(PATH, "modified"), entry(other, "added")],
                {[urlOf(PATH)]: draftYaml(), [urlOf(other)]: draftYaml(["agent/*"], "make copy")});
            const result = await build(octokit);
            expect(result.drafts).toEqual([]);
            expect(new Set(result.annotations.map(a => a.path))).toEqual(new Set([other, PATH]));
            expect(result.annotations.every(a => a.annotation_level === "failure" && a.message.includes("is not unique"))).toBe(true);
            expect(result.annotations).toContainEqual(expect.objectContaining({path: PATH,
                message: `Pipeline unique prefix platform-example-app-agent-ci is not unique (same name used in ${other} on this branch)`}));
            expect([...result.overriddenPaths].sort()).toEqual([other, PATH].sort());
        });

        it("a failed compare logs a warning and yields nothing", async () => {
            const octokit = fakeOctokit([], {});
            octokit.rest.repos.compareCommitsWithBasehead.mockRejectedValue(new Error("boom"));
            const result = await build(octokit);
            expect(result).toEqual({drafts: [], overriddenPaths: new Set(), annotations: []});
            expect(logMock.warn).toHaveBeenCalled();
        });
    });
});
