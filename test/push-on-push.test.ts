import {vi, describe, beforeEach, afterEach, expect, it} from "vitest";
import nock from "nock";
import pino from "pino";
import myProbotApp from "../src/index.js";
import {Probot, ProbotOctokit} from "probot";
import pushOnPushPayload from "./fixtures/push.on_push.json" with {type: "json"};
import pushDirectPayload from "./fixtures/push.direct.json" with {type: "json"};
import fs from "fs";
import path from "path";
import {GhaHook, GhaLoader} from "../src/gha_loader.js";
import {DispatchContext, Hooks} from "../src/hooks.js";
import {GhaChecks, PRCheckName} from "../src/gha_checks.js";
import {DirectPush} from "../src/direct_push.js";
import {OnPush} from "../src/on_push.js";

const privateKey = fs.readFileSync(path.join(__dirname, "fixtures/mock-cert.pem"), "utf-8");
const API = "https://api.github.com";
const REPO = "example-org/example-repo";
const AFTER = pushOnPushPayload.after;
const BEFORE = pushOnPushPayload.before;
const ZERO = "0".repeat(40);

function onPushHook(over: Partial<GhaHook> = {}): GhaHook {
    return {
        repo_full_name: REPO,
        branch: "main",
        branch_head_sha: undefined,
        file_changes_matcher: "",
        destination_branch_matcher: "",
        hook: "onPush",
        hook_name: "agent-ci",
        path_to_gha_yaml: "apps/example-app/.gha.yaml",
        pipeline_unique_prefix: "platform-example-app-agent-ci",
        pipeline_name: "deploy",
        pipeline_ref: undefined,
        pipeline_params: {},
        shared_params: {},
        slash_command: undefined,
        push_trigger_conditions: {branchMatchesAny: ["agent/*"], pusherIsAny: ["agent-bot"]},
        ...over,
    };
}

function directHook(): GhaHook {
    return {
        repo_full_name: REPO,
        branch: "main",
        branch_head_sha: undefined,
        file_changes_matcher: "apps/example-app/**",
        destination_branch_matcher: "main",
        hook: "onBranchMerge",
        hook_name: "deploy",
        path_to_gha_yaml: "apps/example-app/.gha.yaml",
        pipeline_unique_prefix: "platform-example-app-deploy",
        pipeline_name: "deploy",
        pipeline_ref: undefined,
        pipeline_params: {},
        shared_params: {},
        slash_command: undefined,
        direct_push_pushers: ["release-bot"],
    };
}

const realCreatePRCheck = GhaChecks.prototype.createPRCheck;

const findTrustedHooksMock = vi.spyOn(OnPush.prototype, "findTrustedHooks");
const hasHooksForBranchMock = vi.spyOn(OnPush.prototype, "hasHooksForBranch");
const countHooksForBranchMock = vi.spyOn(GhaLoader.prototype, "countHooksForBranch");
const loadGhaHooksFromCommitsMock = vi.spyOn(GhaLoader.prototype, "loadGhaHooksFromCommits");
const loadAllGhaYamlForBranchIfNewMock = vi.spyOn(GhaLoader.prototype, "loadAllGhaYamlForBranchIfNew");
const deleteAllGhaHooksForBranchMock = vi.spyOn(GhaLoader.prototype, "deleteAllGhaHooksForBranch");
const findCandidateHooksMock = vi.spyOn(DirectPush.prototype, "findCandidateHooks");
const isPullRequestMergeMock = vi.spyOn(DirectPush.prototype, "isPullRequestMerge");
const collectChangesMock = vi.spyOn(DirectPush.prototype, "collectChanges");
const sleepMock = vi.spyOn(DirectPush.prototype, "sleep");
const runWorkflowForContextMock = vi.spyOn(Hooks.prototype, "runWorkflowForContext");
const createPRCheckMock = vi.spyOn(GhaChecks.prototype, "createPRCheck");
const createWorkflowRunCheckErroredMock = vi.spyOn(GhaChecks.prototype, "createWorkflowRunCheckErrored");
const updatePRCheckNoPipelinesTriggeredMock = vi.spyOn(GhaChecks.prototype, "updatePRCheckNoPipelinesTriggered");
const updatePRCheckForAllErroredPipelinesMock = vi.spyOn(GhaChecks.prototype, "updatePRCheckForAllErroredPipelines");
const updatePRCheckForTriggeredPipelinesMock = vi.spyOn(GhaChecks.prototype, "updatePRCheckForTriggeredPipelines");

const pushCheck = {
    checkRunId: 7,
    checkName: PRCheckName.PushStatus,
    checkRunUrl: "https://gh-check.com/",
    hookType: "onPush" as const,
};

const target = {number: null, head: {sha: AFTER}, base: {repo: {name: "example-repo", owner: {login: "example-org"}}}};

function setDefaults() {
    findTrustedHooksMock.mockResolvedValue([]);
    hasHooksForBranchMock.mockResolvedValue(true);
    countHooksForBranchMock.mockResolvedValue(1);
    loadGhaHooksFromCommitsMock.mockResolvedValue();
    loadAllGhaYamlForBranchIfNewMock.mockResolvedValue();
    deleteAllGhaHooksForBranchMock.mockResolvedValue();
    findCandidateHooksMock.mockResolvedValue(new Map());
    isPullRequestMergeMock.mockResolvedValue(false);
    sleepMock.mockResolvedValue();
    collectChangesMock.mockResolvedValue({
        files: ["apps/example-app/src/main.ts"],
        messages: ["feat(example-app): agent change"],
    });
    runWorkflowForContextMock.mockResolvedValue([{name: "platform-example-app-agent-ci-x", inputs: {}}]);
    createPRCheckMock.mockResolvedValue(pushCheck);
    createWorkflowRunCheckErroredMock.mockResolvedValue();
    updatePRCheckNoPipelinesTriggeredMock.mockResolvedValue("");
    updatePRCheckForAllErroredPipelinesMock.mockResolvedValue("");
    updatePRCheckForTriggeredPipelinesMock.mockResolvedValue("");
}

function nockPush(slug: string | null = "example-app") {
    const scope = nock(API)
        .post("/app/installations/44167724/access_tokens")
        .reply(200, {token: "test", permissions: {pull_requests: "write"}})
        .get(`/repos/${REPO}/contents/.github%2Fgha-conductor-config.yaml`)
        .reply(200, "gha_hooks_file: .gha.yaml");
    if (slug !== null) {
        scope.get("/app").reply(200, {id: 123, slug, name: slug});
    }
    return scope;
}

function clone<T>(o: T): T {
    return JSON.parse(JSON.stringify(o));
}

function triggeredOf(call: number): GhaHook[] {
    return [...(runWorkflowForContextMock.mock.calls[call][2] as Set<GhaHook>)];
}

const timeout = 10000;

describe("trusted onPush triggers", () => {
    let probot: any;

    beforeEach(async () => {
        nock.disableNetConnect();
        setDefaults();
        probot = new Probot({
            appId: 123,
            privateKey,
            // error paths are exercised on purpose; keep their logs out of the test output
            log: pino({level: "silent"}) as any,
            Octokit: ProbotOctokit.defaults({retry: {enabled: false}, throttle: {enabled: false}}),
        });
        await probot.load(myProbotApp);
    });

    afterEach(() => {
        vi.clearAllMocks();
        nock.cleanAll();
    });

    it("first push to a new branch fires the default branch's trusted hook", async () => {
        const hook = onPushHook();
        findTrustedHooksMock.mockResolvedValue([hook]);
        const mock = nockPush();
        const payload = {...clone(pushOnPushPayload), before: ZERO, created: true};
        await probot.receive({name: "push", payload});

        expect(findTrustedHooksMock).toHaveBeenCalledWith(REPO, "main");
        expect(hasHooksForBranchMock).toHaveBeenCalledWith(REPO, "main");
        expect(loadAllGhaYamlForBranchIfNewMock).not.toHaveBeenCalled();
        expect(collectChangesMock).toHaveBeenCalledTimes(1);
        expect(isPullRequestMergeMock).toHaveBeenCalledWith(expect.anything(), "example-org", "example-repo", AFTER, "agent/x");
        expect(createPRCheckMock).toHaveBeenCalledTimes(1);
        expect(createPRCheckMock).toHaveBeenCalledWith(expect.anything(), target, "onPush", AFTER, "push", "trusted",
            expect.stringContaining("agent-ci"));
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
        const [, ctx, , checkId, commandTokens, ext] = runWorkflowForContextMock.mock.calls[0];
        expect(ctx).toStrictEqual({
            owner: "example-org",
            repo: "example-repo",
            defaultBranch: "main",
            triggerEvent: "push",
            prNumber: null,
            branch: "agent/x",
            headSha: AFTER,
            mergeCommitSha: AFTER,
            hookConfig: "trusted",
            variables: {
                PR_HEAD_REF: "agent/x",
                PR_HEAD_SHA: AFTER,
                PR_BASE_REF: "agent/x",
                PR_BASE_SHA: ZERO,
                PR_MERGE_SHA: AFTER,
                PR_NUMBER: "",
                PR_ACTION: "push",
                PUSH_BEFORE_SHA: ZERO,
                PUSH_AFTER_SHA: AFTER,
                PUSH_BRANCH: "agent/x",
                PUSH_PUSHER: "agent-bot",
                PUSH_FORCED: "false",
            },
        } satisfies DispatchContext);
        expect(triggeredOf(0)).toStrictEqual([hook]);
        expect(checkId).toBe(7);
        expect(commandTokens).toBeUndefined();
        expect(ext).toBe(".yaml");
        expect(updatePRCheckForTriggeredPipelinesMock).toHaveBeenCalledWith(expect.anything(), target, pushCheck);
        expect(mock.pendingMocks()).toStrictEqual([]);
    }, timeout);

    it("forced push without commits is evaluated and dispatches", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook()]);
        nockPush();
        const payload = {...clone(pushOnPushPayload), forced: true, commits: [], head_commit: null};
        await probot.receive({name: "push", payload});
        expect(collectChangesMock).toHaveBeenCalledTimes(1);
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
        expect((runWorkflowForContextMock.mock.calls[0][1] as DispatchContext).variables.PUSH_FORCED).toBe("true");
    }, timeout);

    it("deleted branch push dispatches nothing", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook()]);
        const payload = {...clone(pushOnPushPayload), deleted: true, after: ZERO, commits: [], head_commit: null};
        await probot.receive({name: "push", payload});
        expect(deleteAllGhaHooksForBranchMock).toHaveBeenCalledWith(REPO, "agent/x");
        expect(findTrustedHooksMock).not.toHaveBeenCalled();
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("empty non-forced push and tag push are ignored", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook({push_trigger_conditions: {branchMatchesAny: ["**"]}})]);
        nockPush(null);
        await probot.receive({name: "push", payload: {...clone(pushOnPushPayload), commits: [], head_commit: null}});
        nockPush(null);
        await probot.receive({name: "push", payload: {...clone(pushOnPushPayload), ref: "refs/tags/v1.0.0"}});
        expect(findTrustedHooksMock).not.toHaveBeenCalled();
        expect(hasHooksForBranchMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("PR merge push dispatches nothing", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook()]);
        isPullRequestMergeMock.mockResolvedValue(true);
        nockPush();
        await probot.receive({name: "push", payload: pushOnPushPayload});
        expect(isPullRequestMergeMock).toHaveBeenCalledTimes(1);
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("retries the PR lookup when a trusted candidate's hooks file changed", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook()]);
        isPullRequestMergeMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        collectChangesMock.mockResolvedValue({
            files: ["apps/example-app/src/main.ts", "apps/example-app/.gha.yaml"],
            messages: ["feat(example-app): agent change"],
        });
        nockPush();
        await probot.receive({name: "push", payload: pushOnPushPayload});
        expect(isPullRequestMergeMock).toHaveBeenCalledTimes(2);
        expect(sleepMock).toHaveBeenCalledWith(3000);
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("push to the default branch adding an onPush hook in the same push fires nothing", async () => {
        // the snapshot before the reload is empty; the reload makes the new hook visible afterwards
        findTrustedHooksMock.mockResolvedValueOnce([]).mockResolvedValue([onPushHook({push_trigger_conditions: {branchMatchesAny: ["main"]}})]);
        nockPush(null);
        const payload = clone(pushOnPushPayload);
        payload.ref = "refs/heads/main";
        payload.commits[0].added = ["apps/example-app/.gha.yaml"];
        await probot.receive({name: "push", payload});
        expect(loadGhaHooksFromCommitsMock).toHaveBeenCalledTimes(1);
        expect(findTrustedHooksMock).toHaveBeenCalledTimes(1);
        expect(findTrustedHooksMock.mock.invocationCallOrder[0]).toBeLessThan(loadGhaHooksFromCommitsMock.mock.invocationCallOrder[0]);
        expect(collectChangesMock).not.toHaveBeenCalled();
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("push to the default branch fires hooks from the pre-push snapshot", async () => {
        const hook = onPushHook({push_trigger_conditions: {branchMatchesAny: ["main"], pusherIsAny: ["agent-bot"]}});
        findTrustedHooksMock.mockResolvedValueOnce([hook]).mockResolvedValue([]);
        nockPush();
        const payload = {...clone(pushOnPushPayload), ref: "refs/heads/main"};
        await probot.receive({name: "push", payload});
        expect(findTrustedHooksMock).toHaveBeenCalledTimes(1);
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
        expect(triggeredOf(0)).toStrictEqual([hook]);
        expect((runWorkflowForContextMock.mock.calls[0][1] as DispatchContext).branch).toBe("main");
    }, timeout);

    it("push to the default branch drops snapshot hooks loaded at the pushed commit", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook({
            branch_head_sha: AFTER,
            push_trigger_conditions: {branchMatchesAny: ["main"]},
        })]);
        nockPush(null);
        await probot.receive({name: "push", payload: {...clone(pushOnPushPayload), ref: "refs/heads/main"}});
        expect(collectChangesMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("default branch without rows is loaded first, then its trusted hook dispatches", async () => {
        hasHooksForBranchMock.mockResolvedValue(false);
        findTrustedHooksMock.mockResolvedValue([onPushHook()]);
        nockPush();
        await probot.receive({name: "push", payload: pushOnPushPayload});
        expect(loadAllGhaYamlForBranchIfNewMock).toHaveBeenCalledTimes(1);
        expect(loadAllGhaYamlForBranchIfNewMock).toHaveBeenCalledWith(expect.anything(), REPO, "main", ".gha.yaml");
        expect(loadAllGhaYamlForBranchIfNewMock.mock.invocationCallOrder[0]).toBeLessThan(findTrustedHooksMock.mock.invocationCallOrder[0]);
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
    }, timeout);

    it("push by the app's own bot is ignored", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook({push_trigger_conditions: {branchMatchesAny: ["agent/*"]}})]);
        const mock = nockPush("example-app");
        const payload = clone(pushOnPushPayload);
        payload.sender.login = "example-app[bot]";
        await probot.receive({name: "push", payload});
        expect(mock.pendingMocks()).toStrictEqual([]);
        expect(collectChangesMock).not.toHaveBeenCalled();
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("bot login is resolved once; a failed lookup is cached as unknown and pushes are still evaluated", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook()]);
        const mock = nockPush(null).get("/app").reply(500, {message: "boom"});
        await probot.receive({name: "push", payload: pushOnPushPayload});
        nockPush(null);
        await probot.receive({name: "push", payload: pushOnPushPayload});
        expect(mock.pendingMocks()).toStrictEqual([]);
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(2);
    }, timeout);

    it("creates push-status with the reasons in output.text", async () => {
        findTrustedHooksMock.mockResolvedValue([
            onPushHook(),
            onPushHook({hook_name: "release", pipeline_unique_prefix: "platform-example-app-release",
                push_trigger_conditions: {branchMatchesAny: ["release/*"]}}),
        ]);
        createPRCheckMock.mockImplementation(function (this: GhaChecks, ...args: Parameters<GhaChecks["createPRCheck"]>) {
            return realCreatePRCheck.apply(this, args);
        });
        const created: Record<string, any>[] = [];
        const mock = nockPush()
            .post(`/repos/${REPO}/check-runs`, (body: Record<string, any>) => {
                created.push(body);
                return true;
            })
            .reply(201, {id: 7, html_url: "https://github.com/example-org/example-repo/runs/7"});
        await probot.receive({name: "push", payload: pushOnPushPayload});
        expect(mock.pendingMocks()).toStrictEqual([]);
        expect(created).toHaveLength(1);
        expect(created[0].name).toBe("push-status");
        expect(created[0].head_sha).toBe(AFTER);
        expect(created[0].output.text).toContain("### Triggered");
        expect(created[0].output.text).toContain("- agent-ci: branch agent/x, pusher agent-bot");
        expect(created[0].output.text).toContain("### Not triggered");
        expect(created[0].output.text).toContain("- release: branchMatchesAny: branch agent/x matches none of release/*");
        expect(triggeredOf(0).map(h => h.hook_name)).toStrictEqual(["agent-ci"]);
    }, timeout);

    it("no trusted hook fired creates no check", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook({push_trigger_conditions: {branchMatchesAny: ["release/*"]}})]);
        nockPush();
        await probot.receive({name: "push", payload: pushOnPushPayload});
        expect(collectChangesMock).toHaveBeenCalledTimes(1);
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("push-status creation failure dispatches nothing", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook()]);
        createPRCheckMock.mockResolvedValue({...pushCheck, checkRunId: 0});
        nockPush();
        await probot.receive({name: "push", payload: pushOnPushPayload});
        expect(createPRCheckMock).toHaveBeenCalledTimes(1);
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("redelivered push reports the deduped run on push-status", async () => {
        findTrustedHooksMock.mockResolvedValue([onPushHook()]);
        runWorkflowForContextMock.mockResolvedValue([{name: "platform-example-app-agent-ci-x", inputs: {}, deduped: true}]);
        nockPush();
        await probot.receive({name: "push", payload: pushOnPushPayload});
        expect(updatePRCheckNoPipelinesTriggeredMock).toHaveBeenCalledWith(expect.anything(), target, pushCheck,
            "Already triggered by an earlier delivery of this push.");
    }, timeout);

    it("a push matching both a directPush hook and a trusted onPush hook dispatches both", async () => {
        // documented double run: phase 1 directPush and onPush are separate paths sharing the push lookups
        const direct = directHook();
        const trusted = onPushHook({push_trigger_conditions: {branchMatchesAny: ["main"], pusherIsAny: ["release-bot"]}});
        const snapshot = new Map([[direct.pipeline_unique_prefix, [direct]]]);
        findCandidateHooksMock.mockResolvedValue(snapshot);
        findTrustedHooksMock.mockResolvedValueOnce([trusted]).mockResolvedValue([]);
        collectChangesMock.mockResolvedValue({
            files: ["apps/example-app/deploy/values.yaml"],
            messages: ["chore(example-app): bump image tag"],
        });
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(collectChangesMock).toHaveBeenCalledTimes(1);
        expect(isPullRequestMergeMock).toHaveBeenCalledTimes(1);
        expect(createPRCheckMock).toHaveBeenCalledTimes(2);
        expect(createPRCheckMock.mock.calls[0][2]).toBe("onBranchMerge");
        expect(createPRCheckMock.mock.calls[1][2]).toBe("onPush");
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(2);
        expect(triggeredOf(0)).toStrictEqual([direct]);
        expect(triggeredOf(1)).toStrictEqual([trusted]);
        expect((runWorkflowForContextMock.mock.calls[0][1] as DispatchContext).hookConfig).toBeUndefined();
        expect((runWorkflowForContextMock.mock.calls[1][1] as DispatchContext).hookConfig).toBe("trusted");
    }, timeout);

    it("onPush lookup errors never break the direct push path", async () => {
        const direct = directHook();
        findCandidateHooksMock.mockResolvedValue(new Map([[direct.pipeline_unique_prefix, [direct]]]));
        findTrustedHooksMock.mockRejectedValue(new Error("db down"));
        collectChangesMock.mockResolvedValue({
            files: ["apps/example-app/deploy/values.yaml"],
            messages: ["chore(example-app): bump image tag"],
        });
        nockPush(null);
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(loadGhaHooksFromCommitsMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
        expect(triggeredOf(0)).toStrictEqual([direct]);
    }, timeout);

    it("onPush errors for another branch never break the direct push path", async () => {
        const direct = {...directHook(), branch: "agent/x", destination_branch_matcher: "agent/x"};
        findCandidateHooksMock.mockResolvedValue(new Map([[direct.pipeline_unique_prefix, [direct]]]));
        hasHooksForBranchMock.mockRejectedValue(new Error("db down"));
        nockPush(null);
        const payload = {...clone(pushOnPushPayload), before: BEFORE};
        await expect(probot.receive({name: "push", payload})).resolves.toBeUndefined();
        expect(findCandidateHooksMock).toHaveBeenCalledWith(REPO, "agent/x", "agent-bot");
        expect(findTrustedHooksMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
        expect(triggeredOf(0)).toStrictEqual([direct]);
        expect((runWorkflowForContextMock.mock.calls[0][1] as DispatchContext).hookConfig).toBeUndefined();
    }, timeout);
});
