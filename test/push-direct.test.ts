import {vi, describe, beforeEach, afterEach, expect, it} from "vitest";
import nock from "nock";
import myProbotApp from "../src/index.js";
import {Probot, ProbotOctokit} from "probot";
import pushDirectPayload from "./fixtures/push.direct.json" with {type: "json"};
import pullRequestOpenedPayload from "./fixtures/pull_request.opened.json" with {type: "json"};
import fs from "fs";
import path from "path";
import {GhaHook, GhaLoader} from "../src/gha_loader.js";
import {DispatchContext, Hooks} from "../src/hooks.js";
import {GhaChecks, PRCheckName} from "../src/gha_checks.js";
import {DirectPush} from "../src/direct_push.js";

const privateKey = fs.readFileSync(path.join(__dirname, "fixtures/mock-cert.pem"), "utf-8");

const PUSH_SUMMARY = "Already triggered by the pull request merge; see pr-merge.";
const PR_SUMMARY = "Already triggered by a direct push of this commit; see push-status.";

function directHook(over: Partial<GhaHook> = {}): GhaHook {
    return {
        repo_full_name: "example-org/example-repo",
        branch: "main",
        branch_head_sha: undefined,
        file_changes_matcher: "apps/example-app/**",
        destination_branch_matcher: "main",
        hook: "onBranchMerge",
        hook_name: "deploy",
        path_to_gha_yaml: "apps/example-app/.gha.yaml",
        pipeline_unique_prefix: "example-app-deploy",
        pipeline_name: "deploy",
        pipeline_ref: undefined,
        pipeline_params: {},
        shared_params: {},
        slash_command: undefined,
        direct_push_pushers: ["release-bot"],
        ...over,
    };
}

function snapshotOf(...hooks: GhaHook[]): Map<string, GhaHook[]> {
    const m = new Map<string, GhaHook[]>();
    for (const h of hooks) {
        m.set(h.pipeline_unique_prefix, [...(m.get(h.pipeline_unique_prefix) ?? []), h]);
    }
    return m;
}

const countHooksForBranchMock = vi.spyOn(GhaLoader.prototype, "countHooksForBranch");
const loadGhaHooksFromCommitsMock = vi.spyOn(GhaLoader.prototype, "loadGhaHooksFromCommits");
const loadAllGhaYamlForBranchIfNewMock = vi.spyOn(GhaLoader.prototype, "loadAllGhaYamlForBranchIfNew");
const validateGhaYamlFilesMock = vi.spyOn(GhaLoader.prototype, "validateGhaYamlFiles");
const loadGhaHooksMock = vi.spyOn(GhaLoader.prototype, "loadGhaHooks");
const findCandidateHooksMock = vi.spyOn(DirectPush.prototype, "findCandidateHooks");
const isPullRequestMergeMock = vi.spyOn(DirectPush.prototype, "isPullRequestMerge");
const collectChangesMock = vi.spyOn(DirectPush.prototype, "collectChanges");
const filterMock = vi.spyOn(DirectPush.prototype, "filter");
const sleepMock = vi.spyOn(DirectPush.prototype, "sleep");
const filterTriggeredHooksMock = vi.spyOn(Hooks.prototype, "filterTriggeredHooks");
const runWorkflowMock = vi.spyOn(Hooks.prototype, "runWorkflow");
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
    hookType: "onBranchMerge" as const,
};

function setDefaults() {
    countHooksForBranchMock.mockResolvedValue(1);
    loadGhaHooksFromCommitsMock.mockResolvedValue();
    loadAllGhaYamlForBranchIfNewMock.mockResolvedValue();
    validateGhaYamlFilesMock.mockResolvedValue([]);
    loadGhaHooksMock.mockResolvedValue({hooks: [], hookFilesModified: new Set([])});
    findCandidateHooksMock.mockResolvedValue(new Map());
    isPullRequestMergeMock.mockResolvedValue(false);
    sleepMock.mockResolvedValue();
    collectChangesMock.mockResolvedValue({
        files: ["apps/example-app/deploy/values.yaml"],
        messages: ["chore(example-app): bump image tag"],
    });
    filterTriggeredHooksMock.mockResolvedValue(new Set());
    runWorkflowMock.mockResolvedValue([]);
    runWorkflowForContextMock.mockResolvedValue([{name: "example-app-deploy-x", inputs: {}}]);
    createPRCheckMock.mockResolvedValue(pushCheck);
    createWorkflowRunCheckErroredMock.mockResolvedValue();
    updatePRCheckNoPipelinesTriggeredMock.mockResolvedValue("");
    updatePRCheckForAllErroredPipelinesMock.mockResolvedValue("");
    updatePRCheckForTriggeredPipelinesMock.mockResolvedValue("");
}

function nockPush(owner = "example-org", repo = "example-repo") {
    return nock("https://api.github.com")
        .post("/app/installations/44167724/access_tokens")
        .reply(200, {token: "test", permissions: {pull_requests: "write"}})
        .get(`/repos/${owner}/${repo}/contents/.github%2Fgha-conductor-config.yaml`)
        .reply(200, "gha_hooks_file: .gha.yaml");
}

function clone<T>(o: T): T {
    return JSON.parse(JSON.stringify(o));
}

const timeout = 10000;

describe("direct push triggers", () => {
    let probot: any;

    beforeEach(async () => {
        nock.disableNetConnect();
        setDefaults();
        probot = new Probot({
            appId: 123,
            privateKey,
            Octokit: ProbotOctokit.defaults({retry: {enabled: false}, throttle: {enabled: false}}),
        });
        await probot.load(myProbotApp);
    });

    afterEach(() => {
        vi.clearAllMocks();
        nock.cleanAll();
    });

    it("matching direct push dispatches once with push-status", async () => {
        const hook = directHook();
        findCandidateHooksMock.mockResolvedValue(snapshotOf(hook));
        const mock = nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});

        expect(isPullRequestMergeMock).toHaveBeenCalledWith(expect.anything(), "example-org", "example-repo", pushDirectPayload.after, "main");
        expect(collectChangesMock).toHaveBeenCalledTimes(1);
        expect(createPRCheckMock).toHaveBeenCalledTimes(1);
        expect(createPRCheckMock).toHaveBeenCalledWith(
            expect.anything(),
            {number: null, head: {sha: pushDirectPayload.after}, base: {repo: {name: "example-repo", owner: {login: "example-org"}}}},
            "onBranchMerge",
            pushDirectPayload.after,
            "push",
        );
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
        const [, ctx, triggered, checkId, commandTokens, ext] = runWorkflowForContextMock.mock.calls[0];
        expect(ctx).toStrictEqual({
            owner: "example-org",
            repo: "example-repo",
            defaultBranch: "main",
            triggerEvent: "push",
            prNumber: null,
            branch: "main",
            headSha: pushDirectPayload.after,
            mergeCommitSha: pushDirectPayload.after,
            variables: {
                PR_HEAD_REF: "main",
                PR_HEAD_SHA: pushDirectPayload.after,
                PR_BASE_REF: "main",
                PR_BASE_SHA: pushDirectPayload.before,
                PR_MERGE_SHA: pushDirectPayload.after,
                PR_NUMBER: "",
                PR_ACTION: "push",
                PUSH_BEFORE_SHA: pushDirectPayload.before,
                PUSH_AFTER_SHA: pushDirectPayload.after,
                PUSH_BRANCH: "main",
                PUSH_PUSHER: "release-bot",
                PUSH_FORCED: "false",
            },
        } satisfies DispatchContext);
        expect(Object.values((ctx as DispatchContext).variables).every(v => typeof v === "string")).toBe(true);
        expect([...(triggered as Set<GhaHook>)]).toStrictEqual([hook]);
        expect(checkId).toBe(7);
        expect(commandTokens).toBeUndefined();
        expect(ext).toBe(".yaml");
        expect(updatePRCheckForTriggeredPipelinesMock).toHaveBeenCalledTimes(1);
        expect(updatePRCheckForTriggeredPipelinesMock.mock.calls[0][1]).toStrictEqual(
            {number: null, head: {sha: pushDirectPayload.after}, base: {repo: {name: "example-repo", owner: {login: "example-org"}}}});
        expect(updatePRCheckNoPipelinesTriggeredMock).not.toHaveBeenCalled();
        expect(runWorkflowMock).not.toHaveBeenCalled();
        expect(mock.pendingMocks()).toStrictEqual([]);
    }, timeout);

    it("forced push passes PUSH_FORCED as the string true", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        nockPush();
        const payload = {...clone(pushDirectPayload), forced: true};
        await probot.receive({name: "push", payload});
        const ctx = runWorkflowForContextMock.mock.calls[0][1] as DispatchContext;
        expect(ctx.variables.PUSH_FORCED).toBe("true");
    }, timeout);

    it("uses sender.login not commit author", async () => {
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(pushDirectPayload.commits[0].author.username).toBe("ci-pipeline");
        expect(findCandidateHooksMock).toHaveBeenCalledTimes(1);
        expect(findCandidateHooksMock).toHaveBeenCalledWith("example-org/example-repo", "main", "release-bot");
    }, timeout);

    it("no candidate match creates no check", async () => {
        const mock = nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(findCandidateHooksMock).toHaveBeenCalledTimes(1);
        expect(isPullRequestMergeMock).not.toHaveBeenCalled();
        expect(collectChangesMock).not.toHaveBeenCalled();
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
        expect(mock.pendingMocks()).toStrictEqual([]);
    }, timeout);

    it("hook without directPush does not fire", async () => {
        // a plain onBranchMerge hook is never a candidate, so the snapshot is empty
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
        expect(runWorkflowMock).not.toHaveBeenCalled();
    }, timeout);

    it("PR merge push dispatches nothing", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        isPullRequestMergeMock.mockResolvedValue(true);
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(isPullRequestMergeMock).toHaveBeenCalledTimes(1);
        expect(filterMock).not.toHaveBeenCalled();
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("snapshot newer than before dispatches nothing and skips the PR lookup", async () => {
        const cached = "3".repeat(40);
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook({branch_head_sha: cached})));
        const mock = nockPush()
            .get(`/repos/example-org/example-repo/compare/${cached}...${pushDirectPayload.before}`)
            .query({per_page: 1})
            .reply(200, {status: "behind"});
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(mock.pendingMocks()).toStrictEqual([]);
        expect(isPullRequestMergeMock).not.toHaveBeenCalled();
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("new branch push dispatches nothing", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        nockPush();
        const payload = {...clone(pushDirectPayload), before: "0".repeat(40)};
        await probot.receive({name: "push", payload});
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("retries PR lookup when a candidate hooks file changed", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        isPullRequestMergeMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        collectChangesMock.mockResolvedValue({
            files: ["apps/example-app/deploy/values.yaml", "apps/example-app/.gha.yaml"],
            messages: ["chore(example-app): update hooks"],
        });
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(isPullRequestMergeMock).toHaveBeenCalledTimes(2);
        expect(sleepMock).toHaveBeenCalledTimes(1);
        expect(sleepMock).toHaveBeenCalledWith(3000);
        expect(sleepMock.mock.invocationCallOrder[0]).toBeLessThan(isPullRequestMergeMock.mock.invocationCallOrder[1]);
        expect(filterMock).not.toHaveBeenCalled();
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("dispatches after all PR lookup retries miss for a genuine direct push of a hooks file", async () => {
        const hook = directHook();
        findCandidateHooksMock.mockResolvedValue(snapshotOf(hook));
        collectChangesMock.mockResolvedValue({
            files: ["apps/example-app/deploy/values.yaml", "apps/example-app/.gha.yaml"],
            messages: ["chore(example-app): update hooks"],
        });
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(isPullRequestMergeMock).toHaveBeenCalledTimes(4);
        expect(sleepMock).toHaveBeenCalledTimes(3);
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
        expect([...(runWorkflowForContextMock.mock.calls[0][2] as Set<GhaHook>)]).toStrictEqual([hook]);
    }, timeout);

    it("no retry when no hooks file changed", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(isPullRequestMergeMock).toHaveBeenCalledTimes(1);
        expect(sleepMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
    }, timeout);

    it("collects changes before the PR lookup", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(collectChangesMock.mock.invocationCallOrder[0]).toBeLessThan(isPullRequestMergeMock.mock.invocationCallOrder[0]);
    }, timeout);

    it("no matching files after filter creates no check", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook({file_changes_matcher: "apps/other-app/**"})));
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(filterMock).toHaveBeenCalledTimes(1);
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("uses pre-push snapshot when the push also changes hooks", async () => {
        const snapshotHook = directHook();
        findCandidateHooksMock.mockResolvedValue(snapshotOf(snapshotHook));
        const mock = nockPush();
        const payload = clone(pushDirectPayload);
        payload.commits[0].modified = ["apps/example-app/deploy/values.yaml", "apps/example-app/.gha.yaml"];
        await probot.receive({name: "push", payload});
        expect(findCandidateHooksMock).toHaveBeenCalledTimes(1);
        expect(loadGhaHooksFromCommitsMock).toHaveBeenCalledTimes(1);
        expect(findCandidateHooksMock.mock.invocationCallOrder[0])
            .toBeLessThan(loadGhaHooksFromCommitsMock.mock.invocationCallOrder[0]);
        const triggered = runWorkflowForContextMock.mock.calls[0][2] as Set<GhaHook>;
        expect(triggered.size).toBe(1);
        expect([...triggered][0]).toBe(snapshotHook);
        expect(mock.pendingMocks()).toStrictEqual([]);
    }, timeout);

    it("reads workflow_file_extension from the pre-push config", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        // first fetch is the pre-push config; the push changes the config on main, so the reload fetches again
        const mock = nock("https://api.github.com")
            .post("/app/installations/44167724/access_tokens")
            .reply(200, {token: "test", permissions: {pull_requests: "write"}})
            .get("/repos/example-org/example-repo/contents/.github%2Fgha-conductor-config.yaml")
            .reply(200, "gha_hooks_file: .gha.yaml\nworkflow_file_extension: .yml")
            .get("/repos/example-org/example-repo/contents/.github%2Fgha-conductor-config.yaml")
            .reply(200, "gha_hooks_file: .gha.yaml\nworkflow_file_extension: .pushed");
        const payload = clone(pushDirectPayload);
        payload.commits[0].modified.push(".github/gha-conductor-config.yaml");
        await probot.receive({name: "push", payload});
        expect(mock.pendingMocks()).toStrictEqual([]);
        expect(runWorkflowForContextMock).toHaveBeenCalledTimes(1);
        expect(runWorkflowForContextMock.mock.calls[0][5]).toBe(".yml");
    }, timeout);

    it("uncached branch loads nothing and dispatches nothing", async () => {
        countHooksForBranchMock.mockResolvedValue(0);
        nockPush();
        const payload = clone(pushDirectPayload);
        payload.ref = "refs/heads/feature-1";
        payload.commits[0].modified.push("apps/example-app/.gha.yaml");
        await probot.receive({name: "push", payload});
        expect(findCandidateHooksMock).toHaveBeenCalledWith("example-org/example-repo", "feature-1", "release-bot");
        expect(countHooksForBranchMock).toHaveBeenCalledWith("example-org/example-repo", "feature-1");
        expect(loadGhaHooksFromCommitsMock).not.toHaveBeenCalled();
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("tag push and empty push are ignored", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        nockPush();
        const tagPayload = {...clone(pushDirectPayload), ref: "refs/tags/v1.0.0"};
        await probot.receive({name: "push", payload: tagPayload});
        nockPush();
        const emptyPayload = {...clone(pushDirectPayload), commits: [], head_commit: null};
        await probot.receive({name: "push", payload: emptyPayload});
        expect(findCandidateHooksMock).not.toHaveBeenCalled();
        expect(isPullRequestMergeMock).not.toHaveBeenCalled();
        expect(createPRCheckMock).not.toHaveBeenCalled();
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("push-status creation failure dispatches nothing", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        createPRCheckMock.mockResolvedValue({...pushCheck, checkRunId: 0});
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(createPRCheckMock).toHaveBeenCalledTimes(1);
        expect(runWorkflowForContextMock).not.toHaveBeenCalled();
    }, timeout);

    it("push after PR merge already dispatched reports handled by pr-merge", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        runWorkflowForContextMock.mockResolvedValue([{name: "example-app-deploy-x", inputs: {}, deduped: true}]);
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(updatePRCheckNoPipelinesTriggeredMock).toHaveBeenCalledTimes(1);
        expect(updatePRCheckNoPipelinesTriggeredMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), pushCheck, PUSH_SUMMARY);
        expect(updatePRCheckForTriggeredPipelinesMock).not.toHaveBeenCalled();
        expect(updatePRCheckForAllErroredPipelinesMock).not.toHaveBeenCalled();
        expect(createWorkflowRunCheckErroredMock).not.toHaveBeenCalled();
    }, timeout);

    it("push with all errored (non-deduped) runs reports errored pipelines only", async () => {
        findCandidateHooksMock.mockResolvedValue(snapshotOf(directHook()));
        const errored = {name: "example-app-deploy-x", inputs: {}, error: "boom"};
        runWorkflowForContextMock.mockResolvedValue([errored, {name: "other-x", inputs: {}, deduped: true}]);
        nockPush();
        await probot.receive({name: "push", payload: pushDirectPayload});
        expect(createWorkflowRunCheckErroredMock).toHaveBeenCalledTimes(1);
        expect(createWorkflowRunCheckErroredMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), "onBranchMerge", pushDirectPayload.after, errored);
        expect(updatePRCheckForAllErroredPipelinesMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), pushCheck, [errored]);
        expect(updatePRCheckForTriggeredPipelinesMock).not.toHaveBeenCalled();
    }, timeout);
});

describe("PR merge path dedupe reporting", () => {
    let probot: any;

    beforeEach(async () => {
        nock.disableNetConnect();
        setDefaults();
        probot = new Probot({
            appId: 123,
            privateKey,
            Octokit: ProbotOctokit.defaults({retry: {enabled: false}, throttle: {enabled: false}}),
        });
        await probot.load(myProbotApp);
    });

    afterEach(() => {
        vi.clearAllMocks();
        nock.cleanAll();
    });

    const mergedPayload = {
        ...pullRequestOpenedPayload,
        action: "closed",
        pull_request: {
            ...pullRequestOpenedPayload.pull_request,
            merged: true,
            merge_commit_sha: "b2a4cf69f2f60bc8d91cd23dcd80bf571736dee8",
        },
    };

    function nockMerge() {
        return nock("https://api.github.com")
            .post("/app/installations/44167724/access_tokens")
            .reply(200, {token: "test", permissions: {pull_requests: "write"}})
            .get("/repos/mdolinin/mono-repo-example/contents/.github%2Fgha-conductor-config.yaml")
            .reply(200, "gha_hooks_file: .gha.yaml")
            .get("/repos/mdolinin/mono-repo-example/pulls/27/files")
            .reply(200, [{filename: "test.sh"}]);
    }

    it("PR merge path reports pipelines handled by push", async () => {
        createPRCheckMock.mockResolvedValue({...pushCheck, checkName: PRCheckName.PRMerge});
        runWorkflowMock.mockResolvedValue([{name: "example-app-deploy-x", inputs: {}, deduped: true}]);
        const mock = nockMerge();
        await probot.receive({name: "pull_request", payload: mergedPayload});
        expect(runWorkflowMock).toHaveBeenCalledTimes(1);
        expect(updatePRCheckNoPipelinesTriggeredMock).toHaveBeenCalledTimes(1);
        expect(updatePRCheckNoPipelinesTriggeredMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), PR_SUMMARY);
        expect(updatePRCheckForTriggeredPipelinesMock).not.toHaveBeenCalled();
        expect(updatePRCheckForAllErroredPipelinesMock).not.toHaveBeenCalled();
        expect(createWorkflowRunCheckErroredMock).not.toHaveBeenCalled();
        expect(mock.pendingMocks()).toStrictEqual([]);
    }, timeout);

    it("PR merge path with some deduped and some triggered takes the triggered path", async () => {
        runWorkflowMock.mockResolvedValue([
            {name: "a-x", inputs: {}, deduped: true},
            {name: "b-x", inputs: {}},
        ]);
        nockMerge();
        await probot.receive({name: "pull_request", payload: mergedPayload});
        expect(updatePRCheckForTriggeredPipelinesMock).toHaveBeenCalledTimes(1);
        expect(updatePRCheckNoPipelinesTriggeredMock).not.toHaveBeenCalled();
        expect(updatePRCheckForAllErroredPipelinesMock).not.toHaveBeenCalled();
    }, timeout);

    it("PR merge path with errored and deduped reports all errored", async () => {
        const errored = {name: "a-x", inputs: {}, error: "boom"};
        runWorkflowMock.mockResolvedValue([errored, {name: "b-x", inputs: {}, deduped: true}]);
        nockMerge();
        await probot.receive({name: "pull_request", payload: mergedPayload});
        expect(createWorkflowRunCheckErroredMock).toHaveBeenCalledTimes(1);
        expect(updatePRCheckForAllErroredPipelinesMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), [errored]);
        expect(updatePRCheckForTriggeredPipelinesMock).not.toHaveBeenCalled();
    }, timeout);
});
