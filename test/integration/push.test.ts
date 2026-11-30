import {afterAll, afterEach, beforeEach, describe, expect, it} from "vitest";
import nock from "nock";
import pino from "pino";
import fs from "fs";
import path from "path";
import {Probot, ProbotOctokit} from "probot";
import myProbotApp from "../../src/index.js";
import db, {gha_hooks, gha_workflow_runs} from "../../src/db/database.js";
import {Hooks} from "../../src/hooks.js";
import pushDirectPayload from "../fixtures/push.direct.json" with {type: "json"};
import pushOnPushPayload from "../fixtures/push.on_push.json" with {type: "json"};
import {DIRECT_PUSH, hooksYaml, REPO, resetDb, seedHooks, silentLog} from "./helpers.js";

// The push webhook end to end against real Postgres: hooks snapshot, run claiming and dedupe, run records and
// check aggregation all hit the database; only GitHub is mocked.
const privateKey = fs.readFileSync(path.join(__dirname, "../fixtures/mock-cert.pem"), "utf-8");
const API = "https://api.github.com";
const R = `/repos/${REPO}`;
const BEFORE = pushDirectPayload.before;
const AFTER = pushDirectPayload.after;

const WORKFLOW_FILE = `
on:
  workflow_dispatch:
    inputs:
      PIPELINE_NAME:
        required: true
      SERIALIZED_VARIABLES:
        required: true
`;

interface GitHubMock {
    dispatches: Record<string, any>[];
    checkCreates: Record<string, any>[];
    checkUpdates: Record<string, any>[];
}

// nock 15 evaluates every interceptor's body matcher for each request (whatever its path) and hangs on reply
// callbacks for Octokit POSTs, so requests are recorded once, by body shape, from the matcher that accepts them.
function recorder(seen: GitHubMock, kind: keyof GitHubMock) {
    return (body: Record<string, any>) => {
        // GET requests reach body matchers too, with an empty string body
        if (typeof body !== "object" || body === null) {
            return false;
        }
        const shape: keyof GitHubMock = "inputs" in body ? "dispatches" : "head_sha" in body ? "checkCreates" : "checkUpdates";
        if (shape === kind) {
            seen[kind].push(body);
        }
        return shape === kind;
    };
}

function mockGitHub(opts: { pullsForCommit?: unknown[] } = {}): GitHubMock {
    const seen: GitHubMock = {dispatches: [], checkCreates: [], checkUpdates: []};
    nock(API).persist()
        .post("/app/installations/44167724/access_tokens")
        .reply(200, {token: "test", permissions: {pull_requests: "write", checks: "write", actions: "write"}})
        .get(`${R}/contents/.github%2Fgha-conductor-config.yaml`)
        .reply(200, "gha_hooks_file: .gha.yaml")
        // snapshot age check: hooks were cached at `before`
        .get(`${R}/compare/${BEFORE}...${BEFORE}`).query(true)
        .reply(200, {status: "identical", commits: [], files: []})
        // changes of the push
        .get(`${R}/compare/${BEFORE}...${AFTER}`).query(true)
        .reply(200, {
            status: "ahead",
            commits: [{sha: AFTER, commit: {message: "chore(example-app): bump image tag"}}],
            files: [{filename: "apps/example-app/deploy/values.yaml", status: "modified"}],
        })
        .get(`${R}/commits/${AFTER}/pulls`)
        .reply(200, opts.pullsForCommit ?? [])
        .get(`${R}/actions/workflows/deploy.yaml`)
        .reply(200, {state: "active", path: ".github/workflows/deploy.yaml"})
        .get(`${R}/contents/.github%2Fworkflows%2Fdeploy.yaml`).query(true)
        .reply(200, {content: Buffer.from(WORKFLOW_FILE).toString("base64")})
        .post(`${R}/actions/workflows/deploy.yaml/dispatches`, recorder(seen, "dispatches"))
        .reply(200, {workflow_run_id: 9001, run_url: `${API}${R}/actions/runs/9001`, html_url: "https://github.com/example-org/example-repo/actions/runs/9001"})
        .post(`${R}/check-runs`, recorder(seen, "checkCreates"))
        .reply(201, {id: 7, html_url: "https://github.com/example-org/example-repo/runs/7"})
        .patch(/\/repos\/example-org\/example-repo\/check-runs\/\d+/, recorder(seen, "checkUpdates"))
        .reply(200, {});
    return seen;
}

async function receivePush(payload: Record<string, any> = pushDirectPayload) {
    const probot = new Probot({
        appId: 123,
        privateKey,
        log: process.env.IT_DEBUG ? pino({level: "debug"}) as any : silentLog,
        Octokit: ProbotOctokit.defaults({retry: {enabled: false}, throttle: {enabled: false}}),
    });
    await probot.load(myProbotApp);
    await probot.receive({name: "push", id: "1", payload: JSON.parse(JSON.stringify(payload))} as any);
}

afterAll(() => db.dispose());

describe("direct push webhook against Postgres", () => {
    beforeEach(async () => {
        nock.disableNetConnect();
        await resetDb();
        await seedHooks(hooksYaml(DIRECT_PUSH), {branchHeadSha: BEFORE});
    });

    afterEach(() => {
        nock.cleanAll();
    });

    it("dispatches an allow-listed direct push once and records it as a push run", async () => {
        const gh = mockGitHub();
        await receivePush();

        expect(gh.dispatches).toHaveLength(1);
        expect(gh.dispatches[0].ref).toBe("main");
        expect(gh.dispatches[0].inputs.PIPELINE_NAME).toBe(`platform-example-app-deploy-${AFTER}`);
        const vars = JSON.parse(gh.dispatches[0].inputs.SERIALIZED_VARIABLES);
        expect(vars).toMatchObject({
            PR_NUMBER: "",
            PR_ACTION: "push",
            PUSH_PUSHER: "release-bot",
            PUSH_BEFORE_SHA: BEFORE,
            PUSH_AFTER_SHA: AFTER,
            PUSH_BRANCH: "main",
            TRIGGER_EVENT: "push",
        });
        expect(gh.checkCreates.map(c => c.name)).toEqual(["push-status"]);

        const rows = await gha_workflow_runs(db).find({repo_full_name: REPO}).all();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            name: "platform-example-app-deploy",
            pr_number: null,
            trigger_event: "push",
            branch: "main",
            head_sha: AFTER,
            merge_commit_sha: AFTER,
            hook: "onBranchMerge",
            pr_check_id: 7n,
            workflow_run_id: 9001n,
        });
    });

    it("does not dispatch again when the same push is redelivered", async () => {
        const gh = mockGitHub();
        await receivePush();
        await receivePush();

        expect(gh.dispatches).toHaveLength(1);
        expect(await gha_workflow_runs(db).count({repo_full_name: REPO})).toBe(1);
        expect(JSON.stringify(gh.checkUpdates.at(-1))).toContain("Already triggered by");
    });

    it("skips the push when the PR merge path already claimed the commit", async () => {
        const hooks = new Hooks(silentLog);
        const prRun = (hooks as any).buildRunRecord("platform-example-app-deploy", "feedface", AFTER, "deploy", {}, 42, 5,
            "onBranchMerge", REPO, false, "pull_request");
        expect(await hooks.claimRun(prRun, "main")).not.toBeNull();

        const gh = mockGitHub();
        await receivePush();

        expect(gh.dispatches).toHaveLength(0);
        expect(JSON.stringify(gh.checkUpdates.at(-1))).toContain("Already triggered by the pull request merge; see pr-merge.");
        const rows = await gha_workflow_runs(db).find({repo_full_name: REPO}).all();
        expect(rows.map(r => r.pr_number)).toEqual([42]);
    });

    it("ignores a push from a pusher that is not allow-listed", async () => {
        const gh = mockGitHub();
        await receivePush({...pushDirectPayload, sender: {...pushDirectPayload.sender, login: "someone-else"}});

        expect(gh.dispatches).toHaveLength(0);
        expect(gh.checkCreates).toHaveLength(0);
        expect(await gha_workflow_runs(db).count({repo_full_name: REPO})).toBe(0);
    });

    it("ignores a push that GitHub associates with a merged PR", async () => {
        const gh = mockGitHub({
            pullsForCommit: [{number: 42, merged_at: "2026-11-27T10:00:00Z", merge_commit_sha: AFTER, base: {ref: "main"}}],
        });
        await receivePush();

        expect(gh.dispatches).toHaveLength(0);
        expect(await gha_workflow_runs(db).count({repo_full_name: REPO})).toBe(0);
    });

    it("drops hooks whose snapshot is newer than the push's before commit", async () => {
        await resetDb();
        await seedHooks(hooksYaml(DIRECT_PUSH), {branchHeadSha: AFTER});
        const gh = mockGitHub();
        await receivePush();

        expect(gh.dispatches).toHaveLength(0);
        expect(await gha_workflow_runs(db).count({repo_full_name: REPO})).toBe(0);
    });
});

const AGENT_ON_PUSH = `
moduleName: example-app
teamNamespace: platform

onPush:
  - name: agent-ci
    pipelineRef:
      name: deploy
    pipelineRunValues:
      params:
        COMMAND: make test
    triggerConditions:
      branchMatchesAny:
        - "agent/*"
      anyOf:
        - pusherIsAny:
            - agent-bot
`;

describe("onPush webhook against Postgres", () => {
    beforeEach(async () => {
        nock.disableNetConnect();
        await resetDb();
        await seedHooks(AGENT_ON_PUSH, {branchHeadSha: BEFORE});
    });

    afterEach(() => {
        nock.cleanAll();
    });

    it("does not authorize a push to the default branch with an onPush hook added by that same push", async () => {
        // main is cached at `before` without any onPush hook; this push adds one matching every push to main
        await resetDb();
        await seedHooks(hooksYaml(DIRECT_PUSH), {branchHeadSha: BEFORE});
        const pushedYaml = `${hooksYaml(DIRECT_PUSH)}
onPush:
  - name: agent-ci
    pipelineRef:
      name: deploy
    pipelineRunValues:
      params:
        COMMAND: make test
    triggerConditions:
      branchMatchesAny:
        - main
`;
        const gh = mockGitHub();
        nock(API).persist()
            .get("/app").reply(200, {id: 123, slug: "example-app", name: "example-app"})
            .get(`${R}/contents/apps%2Fexample-app%2F.gha.yaml`).query({ref: "main"})
            .reply(200, {content: Buffer.from(pushedYaml).toString("base64")});
        const payload = JSON.parse(JSON.stringify(pushOnPushPayload));
        payload.ref = "refs/heads/main";
        payload.commits[0].modified = ["apps/example-app/src/main.ts", "apps/example-app/.gha.yaml"];
        await receivePush(payload);

        // the reload made the new hook visible, but only the pre-push snapshot may authorize this push
        const onPushRows = await gha_hooks(db).find({repo_full_name: REPO, branch: "main", hook: "onPush"}).all();
        expect(onPushRows.map(r => r.pipeline_unique_prefix)).toEqual(["platform-example-app-agent-ci"]);
        expect(gh.dispatches).toHaveLength(0);
        expect(gh.checkCreates).toHaveLength(0);
        expect(await gha_workflow_runs(db).count({repo_full_name: REPO})).toBe(0);
    });

    it("dispatches a trusted onPush hook once and dedupes redelivery", async () => {
        const gh = mockGitHub();
        nock(API).persist().get("/app").reply(200, {id: 123, slug: "example-app", name: "example-app"});
        await receivePush(pushOnPushPayload);
        await receivePush(pushOnPushPayload);

        expect(gh.dispatches).toHaveLength(1);
        expect(gh.dispatches[0].ref).toBe("main");
        expect(gh.dispatches[0].inputs.PIPELINE_NAME).toBe(`platform-example-app-agent-ci-${AFTER}`);
        expect(JSON.parse(gh.dispatches[0].inputs.SERIALIZED_VARIABLES)).toMatchObject({
            COMMAND: "make test",
            PR_NUMBER: "",
            PR_ACTION: "push",
            PUSH_PUSHER: "agent-bot",
            PUSH_BRANCH: "agent/x",
            PUSH_AFTER_SHA: AFTER,
            TRIGGER_EVENT: "push",
            HOOK_CONFIG: "trusted",
            CONCURRENCY_KEY: "platform-example-app-agent-ci-agent/x",
        });
        expect(gh.checkCreates.map(c => c.name)).toEqual(["push-status", "push-status"]);
        expect(gh.checkCreates[0].head_sha).toBe(AFTER);
        expect(gh.checkCreates[0].output.text).toContain("- agent-ci: entry 1: pusher agent-bot");
        expect(JSON.stringify(gh.checkUpdates.at(-1))).toContain("Already triggered by an earlier delivery of this push.");

        const rows = await gha_workflow_runs(db).find({repo_full_name: REPO}).all();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            name: "platform-example-app-agent-ci",
            pr_number: null,
            trigger_event: "push",
            branch: "agent/x",
            head_sha: AFTER,
            merge_commit_sha: AFTER,
            hook: "onPush",
            hook_config: "trusted",
            pr_check_id: 7n,
            workflow_run_id: 9001n,
        });
    });

    const OTHER_APP_ON_PUSH = AGENT_ON_PUSH.replace("moduleName: example-app", "moduleName: other-app")
        .replace("COMMAND: make test", "COMMAND: make other");
    // the branch's own edit of apps/example-app/.gha.yaml: same hook, a different command and a pipelineRef.ref that
    // a draft must ignore
    const DRAFT_ON_PUSH = `${AGENT_ON_PUSH.replace("COMMAND: make test", "COMMAND: make draft")
        .replace("      name: deploy\n", "      name: deploy\n      ref: release\n")}
onPullRequest: []
`;

    function mockBranchFiles(files: { filename: string, status: string, previous_filename?: string }[], contents: Record<string, string>) {
        const scope = nock(API).persist()
            .get("/app").reply(200, {id: 123, slug: "example-app", name: "example-app"})
            .get(`${R}/compare/main...${AFTER}`).query(true)
            .reply(200, {
                status: "ahead",
                commits: [],
                files: files.map(f => ({...f, contents_url: `${API}${R}/contents/${f.filename}?ref=${AFTER}`})),
            });
        for (const [file, content] of Object.entries(contents)) {
            scope.get(`${R}/contents/${file}`).query({ref: AFTER})
                .reply(200, {content: Buffer.from(content).toString("base64")});
        }
    }

    it("draft onPush run is claimed separately from trusted", async () => {
        await seedHooks(OTHER_APP_ON_PUSH, {branchHeadSha: BEFORE, path: "apps/other-app/.gha.yaml"});
        const gh = mockGitHub();
        mockBranchFiles([{filename: "apps/example-app/.gha.yaml", status: "modified"}],
            {"apps/example-app/.gha.yaml": DRAFT_ON_PUSH});
        await receivePush(pushOnPushPayload);
        await receivePush(pushOnPushPayload);

        // the trusted hook from the untouched file runs from main; the edited file's hook runs only as a draft, on the branch
        expect(gh.dispatches).toHaveLength(2);
        const byName = (prefix: string) => gh.dispatches.find(d => d.inputs.PIPELINE_NAME === `${prefix}-${AFTER}`)!;
        const trusted = byName("platform-other-app-agent-ci");
        expect(trusted.ref).toBe("main");
        expect(JSON.parse(trusted.inputs.SERIALIZED_VARIABLES)).toMatchObject({COMMAND: "make other", HOOK_CONFIG: "trusted"});
        const draft = byName("platform-example-app-agent-ci");
        expect(draft.ref).toBe("agent/x");
        expect(JSON.parse(draft.inputs.SERIALIZED_VARIABLES)).toMatchObject({
            COMMAND: "make draft",
            HOOK_CONFIG: "draft",
            PUSH_BRANCH: "agent/x",
            CONCURRENCY_KEY: "platform-example-app-agent-ci-agent/x-draft",
        });
        expect(gh.checkCreates.map(c => c.name)).toEqual(["push-status", "push-status (draft)", "push-status", "push-status (draft)"]);
        expect(gh.checkCreates[1].output.text).toContain("unmerged config on this branch");
        expect(gh.checkCreates[1].output.text).toContain("- agent-ci: entry 1: pusher agent-bot");

        const rows = await gha_workflow_runs(db).find({repo_full_name: REPO}).orderByAsc("id").all();
        expect(rows.map(r => [r.name, r.hook_config, r.branch])).toEqual([
            ["platform-other-app-agent-ci", "trusted", "agent/x"],
            ["platform-example-app-agent-ci", "draft", "agent/x"],
        ]);
    });

    it("a renamed hooks file runs its hooks as drafts without clashing with the old path's rows", async () => {
        const gh = mockGitHub();
        mockBranchFiles([{filename: "apps/renamed-app/.gha.yaml", status: "renamed", previous_filename: "apps/example-app/.gha.yaml"}],
            {"apps/renamed-app/.gha.yaml": DRAFT_ON_PUSH});
        await receivePush(pushOnPushPayload);

        expect(gh.checkUpdates.flatMap(u => u.output?.annotations ?? [])).toEqual([]);
        expect(gh.dispatches).toHaveLength(1);
        expect(gh.dispatches[0].ref).toBe("agent/x");
        expect(JSON.parse(gh.dispatches[0].inputs.SERIALIZED_VARIABLES)).toMatchObject({COMMAND: "make draft", HOOK_CONFIG: "draft"});
        expect(gh.checkCreates.map(c => c.name)).toEqual(["push-status (draft)"]);
    });

    it("an invalid draft file fails push-status (draft) with annotations and dispatches nothing from it", async () => {
        const gh = mockGitHub();
        mockBranchFiles([{filename: "apps/example-app/.gha.yaml", status: "modified"}],
            {"apps/example-app/.gha.yaml": "moduleName: [unclosed\n"});
        await receivePush(pushOnPushPayload);

        expect(gh.dispatches).toHaveLength(0);
        expect(gh.checkCreates.map(c => c.name)).toEqual(["push-status (draft)"]);
        expect(gh.checkUpdates).toHaveLength(1);
        expect(gh.checkUpdates[0].conclusion).toBe("failure");
        expect(gh.checkUpdates[0].output.annotations[0]).toMatchObject({path: "apps/example-app/.gha.yaml", annotation_level: "failure"});
        expect(await gha_workflow_runs(db).count({repo_full_name: REPO})).toBe(0);
    });
});
