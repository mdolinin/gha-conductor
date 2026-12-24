import {ApplicationFunctionOptions, Context, Probot, ProbotOctokit} from "probot";
import {GhaHook, GhaLoader, GhaYamlAnnotation} from "./gha_loader.js";
import {GhaReply} from "./gha_reply.js";
import {DispatchContext, HookConfig, Hooks, TriggeredWorkflow} from "./hooks.js";
import {DirectPush, PushChanges} from "./direct_push.js";
import {OnPush, PushCandidate} from "./on_push.js";
import {PushReplay} from "./push_replay.js";
import {couldFire, type PushFacts} from "./push_conditions.js";
import {GhaChecks, PRCheckAction, PRCheckName} from "./gha_checks.js";
import {BaseBranchTrustChecker} from "./base_branch_trust.js";
import {githubId} from "./github_ids.js";
import type {IncomingMessage, ServerResponse} from "node:http";
import type {components as webhooks} from "@octokit/openapi-webhooks-types";
import {minimatch} from "minimatch";
import {inspect} from "node:util";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";

type CheckRunRerequestedEvent = webhooks["schemas"]["webhook-check-run-rerequested"];
type WorkflowJobCompletedEvent = webhooks["schemas"]["webhook-workflow-job-completed"];
type WorkflowJobInProgressEvent = webhooks["schemas"]["webhook-workflow-job-in-progress"];
type WorkflowJobQueuedEvent = webhooks["schemas"]["webhook-workflow-job-queued"];

const APP_CONFIG_FILE = process.env.APP_CONFIG_FILE || "gha-conductor-config.yaml";
const DEFAULT_GHA_HOOKS_FILE_NAME = process.env.DEFAULT_GHA_HOOKS_FILE_NAME || ".gha.yaml";
const DEFAULT_WORKFLOW_FILE_EXTENSION = process.env.DEFAULT_WORKFLOW_FILE_EXTENSION || ".yaml";
// extra commit -> PR lookups when a push changes a candidate hooks file (the lookup lags right after a merge)
const PR_LOOKUP_RETRIES = 3;
const PR_LOOKUP_RETRY_DELAY_MS = 3000;

const TOKENISE_REGEX =
    /\S+="[^"\\]*(?:\\.[^"\\]*)*"|"[^"\\]*(?:\\.[^"\\]*)*"|\S+/g

type ConfigContext = Pick<Context, "config">;
type PushContext = Context<"push">;
type HookType = Parameters<GhaChecks["createWorkflowRunCheckErrored"]>[2];

// Webhook payload types (probot >= 14) model PR base repo owner as nullable; GitHub always sends it for PRs.
type WithBaseRepoOwner<T> = T & { base: { repo: { owner: { login: string } } } };

function hasBaseRepoOwner<T extends { base: { repo: { owner: { login: string } | null } } }>(pr: T): pr is WithBaseRepoOwner<T> {
    return pr.base.repo.owner !== null;
}

function readAppVersion(cwd: string): string {
    try {
        return JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")).version ?? "unknown";
    } catch {
        return "unknown";
    }
}

export default (app: Probot, {addHandler, cwd = process.cwd()}: ApplicationFunctionOptions) => {

    // HTTP routes can only be added when running under probot's Server; without one (createNodeMiddleware,
    // tests) probot's addHandler throws "No server instance", so the health route is simply skipped.
    const healthBody = JSON.stringify({healthy: true, version: readAppVersion(cwd)});
    try {
        addHandler((req: IncomingMessage, res: ServerResponse) => {
            if (req.method === "GET" && req.url?.split("?")[0] === "/api/health") {
                res.writeHead(200, {"content-type": "application/json"}).end(healthBody);
                return true;
            }
            return false;
        });
    } catch (e) {
        app.log.debug(`Health route not registered: ${(e as Error).message}`);
    }

    const ghaLoader = new GhaLoader(app.log);
    const hooks = new Hooks(app.log);
    const checks = new GhaChecks(app.log);
    const reply = new GhaReply(app.log);
    const directPush = new DirectPush(app.log);
    const onPush = new OnPush(app.log);
    const pushReplay = new PushReplay(app.log);
    const baseBranchTrust = new BaseBranchTrustChecker(app.log);
    const configs = new Map<string, any>();

    async function getValueFromConfig(context: ConfigContext, repo_full_name: string, key: string, reload: boolean = false): Promise<string> {
        let config;
        if (configs.has(repo_full_name) && !reload) {
            config = configs.get(repo_full_name);
        } else {
            config = await context.config(APP_CONFIG_FILE, {
                gha_hooks_file: DEFAULT_GHA_HOOKS_FILE_NAME,
                workflow_file_extension: DEFAULT_WORKFLOW_FILE_EXTENSION
            });
            configs.set(repo_full_name, config);
        }
        return config[key] || "";
    }

    async function getHooksFileNameFromConfig(context: ConfigContext, repo_full_name: string, reload: boolean = false) {
        return await getValueFromConfig(context, repo_full_name, "gha_hooks_file", reload);
    }

    app.on("push", async (context) => {
        const repoFullName = context.payload.repository.full_name;
        // if push was delete branch
        if (context.payload.deleted) {
            const ref = context.payload.ref;
            const branchName = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
            if (ref.startsWith("refs/heads/") && branchName) {
                await ghaLoader.deleteAllGhaHooksForBranch(repoFullName, branchName);
                app.log.info(`Delete all gha hooks for branch ${branchName} in repo ${repoFullName} completed`);
            } else {
                app.log.info(`Delete was for ref ${ref} that is not a branch`);
            }
            return;
        }
        const pushRef = context.payload.ref;
        const pushBranch = pushRef.startsWith("refs/heads/") ? pushRef.slice("refs/heads/".length) : undefined;
        const pusher = context.payload.sender?.login;
        // Authorize from the pre-push config: snapshot the direct-push hooks BEFORE the reload below can
        // apply hook changes made by this very push.
        let snapshot = new Map<string, GhaHook[]>();
        const directPushEligible = pushBranch !== undefined && pusher !== undefined && context.payload.commits.length > 0;
        if (directPushEligible) {
            try {
                snapshot = await directPush.findCandidateHooks(repoFullName, pushBranch, pusher);
            } catch (e) {
                app.log.error(e, `Failed to load direct push hooks for branch ${pushBranch} in repo ${repoFullName}. No direct push hooks will be triggered`);
            }
        }
        // onPush hooks always come from the default branch's config. A push to the default branch may only be
        // authorized by hooks cached before this push, so snapshot them before the reload too.
        const defaultBranch = context.payload.repository.default_branch;
        const onPushEligible = pushBranch !== undefined && pusher !== undefined
            && (context.payload.commits.length > 0 || context.payload.forced);
        let trustedSnapshot: GhaHook[] = [];
        let trustedSnapshotFailed = false;
        if (onPushEligible && pushBranch === defaultBranch) {
            try {
                trustedSnapshot = await onPush.findTrustedHooks(repoFullName, defaultBranch);
            } catch (e) {
                trustedSnapshotFailed = true;
                app.log.error(e, `Failed to load onPush hooks for branch ${defaultBranch} in repo ${repoFullName}. No onPush hooks will be triggered`);
            }
        }
        // dispatch inputs come from the pre-push state too, so read the extension before a config reload
        const workflowFileExtension = snapshot.size > 0 || trustedSnapshot.length > 0
            ? await getValueFromConfig(context, repoFullName, "workflow_file_extension")
            : "";
        await reloadHooksOnPush(context, repoFullName);
        const lookups = sharedPushLookups(context, repoFullName);
        // a direct-push failure still propagates, but only after the independent onPush path had its turn
        let directPushFailure: { error: unknown } | undefined;
        if (directPushEligible && snapshot.size > 0) {
            try {
                await triggerDirectPushHooks(context, repoFullName, pushBranch, pusher, snapshot, workflowFileExtension, lookups);
            } catch (error) {
                directPushFailure = {error};
            }
        }
        // onPush candidates are looked up after the direct push dispatch, so its latency is unchanged
        const onPushCandidates: OnPushCandidates = onPushEligible && !trustedSnapshotFailed
            ? await findOnPushCandidates(context, repoFullName, pushBranch, defaultBranch, trustedSnapshot)
            : {candidates: [], draftAnnotations: [], overriddenPaths: new Set()};
        const onPushWork = onPushCandidates.candidates.length > 0 || onPushCandidates.draftAnnotations.length > 0;
        if (onPushEligible && !trustedSnapshotFailed && !onPushWork) {
            app.log.info(`No onPush candidates for push ${context.payload.after} to ${pushBranch} in ${repoFullName}`);
        }
        if (onPushEligible && onPushWork) {
            try {
                const onPushExtension = pushBranch === defaultBranch
                    ? workflowFileExtension
                    : await getValueFromConfig(context, repoFullName, "workflow_file_extension");
                await triggerOnPushHooks(context, repoFullName, pushBranch, pusher, onPushCandidates, onPushExtension, lookups);
            } catch (e) {
                app.log.error(e, `Failed to trigger onPush hooks for push ${context.payload.after} to ${pushBranch} in repo ${repoFullName}`);
            }
        }
        if (directPushFailure) {
            throw directPushFailure.error;
        }
    });

    /** collectChanges and the PR-merge lookup of one push, each run at most once and shared by every push path. */
    function sharedPushLookups(context: PushContext, repoFullName: string) {
        const after = context.payload.after;
        let changes: Promise<PushChanges> | undefined;
        let firstLookup: Promise<boolean> | undefined;
        let retriedLookup: Promise<boolean> | undefined;
        return {
            changes(owner: string, repo: string): Promise<PushChanges> {
                changes ??= directPush.collectChanges(context.octokit, owner, repo, context.payload);
                return changes;
            },
            /**
             * True when the pushed head is a PR merge. With `retry` (a candidate's hooks file changed) a miss is
             * looked up again, because the commit -> PR lookup lags right after a merge. A retried answer, once
             * known, is returned to every later caller, so no path can act on the less informed first miss.
             */
            async isPullRequestMerge(owner: string, repo: string, branch: string, retry: boolean): Promise<boolean> {
                firstLookup ??= directPush.isPullRequestMerge(context.octokit, owner, repo, after, branch);
                if (await firstLookup) {
                    return true;
                }
                if (!retriedLookup && !retry) {
                    return false;
                }
                retriedLookup ??= (async () => {
                    let prMerge = false;
                    for (let attempt = 1; attempt <= PR_LOOKUP_RETRIES && !prMerge; attempt++) {
                        app.log.info(`Push ${after} to ${branch} in ${repoFullName} changes a candidate hooks file; re-checking for a pull request merge (${attempt}/${PR_LOOKUP_RETRIES})`);
                        await directPush.sleep(PR_LOOKUP_RETRY_DELAY_MS);
                        prMerge = await directPush.isPullRequestMerge(context.octokit, owner, repo, after, branch);
                    }
                    return prMerge;
                })();
                return await retriedLookup;
            },
        };
    }

    type PushLookups = ReturnType<typeof sharedPushLookups>;

    /** Dispatch context of a push run: the same PR_* and PUSH_* variables for every push path. */
    function pushDispatchContext(payload: PushContext["payload"], owner: string, repo: string, branch: string, pusher: string): DispatchContext {
        const after = payload.after;
        return {
            owner,
            repo,
            defaultBranch: payload.repository.default_branch,
            triggerEvent: "push",
            prNumber: null,
            branch,
            headSha: after,
            mergeCommitSha: after,
            variables: {
                PR_HEAD_REF: branch,
                PR_HEAD_SHA: after,
                PR_BASE_REF: branch,
                PR_BASE_SHA: payload.before,
                PR_MERGE_SHA: after,
                PR_NUMBER: "",
                PR_ACTION: "push",
                PUSH_BEFORE_SHA: payload.before,
                PUSH_AFTER_SHA: after,
                PUSH_BRANCH: branch,
                PUSH_PUSHER: pusher,
                PUSH_FORCED: String(payload.forced),
            },
        };
    }

    function groupByPrefix(hooksList: GhaHook[]): Map<string, GhaHook[]> {
        const groups = new Map<string, GhaHook[]>();
        for (const hook of hooksList) {
            groups.set(hook.pipeline_unique_prefix, [...(groups.get(hook.pipeline_unique_prefix) ?? []), hook]);
        }
        return groups;
    }

    // the app's own bot login (`<slug>[bot]`), resolved once per process; undefined when it can't be resolved
    let appBotLogin: Promise<string | undefined> | undefined;

    function getAppBotLogin(): Promise<string | undefined> {
        appBotLogin ??= (async () => {
            try {
                const appOctokit = await app.auth();
                const {data} = await appOctokit.rest.apps.getAuthenticated();
                if (data?.slug) {
                    return `${data.slug}[bot]`;
                }
                app.log.error("The app's own login has no slug; onPush pushes by the app itself will not be ignored");
            } catch (e) {
                app.log.error(e, "Failed to resolve the app's own login; onPush pushes by the app itself will not be ignored");
            }
            return undefined;
        })();
        return appBotLogin;
    }

    interface OnPushCandidates {
        candidates: PushCandidate[];
        /** validation failures of the pushed branch's changed hooks files, reported on push-status (draft) */
        draftAnnotations: GhaYamlAnnotation[];
        /** hooks files the pushed branch changed relative to the default branch (only used for the PR-merge retry) */
        overriddenPaths: Set<string>;
    }

    /**
     * onPush candidates of a push. Trusted ones come from the default branch: for a push to it, the pre-push
     * snapshot minus hooks cached at or after this push; for any other branch, its current rows (the push can't
     * change them). A default branch without rows is loaded first. For any other branch, the onPush hooks of its
     * own changed hooks files are added as drafts of that branch; they never remove a trusted hook. Never throws:
     * on error it logs and returns no candidates.
     */
    async function findOnPushCandidates(context: PushContext, repoFullName: string, branch: string, defaultBranch: string,
                                        trustedSnapshot: GhaHook[]): Promise<OnPushCandidates> {
        const payload = context.payload;
        const none: OnPushCandidates = {candidates: [], draftAnnotations: [], overriddenPaths: new Set()};
        const pusher = payload.sender?.login ?? "";
        // drop hooks that can't fire for this branch and pusher before any GitHub call is spent on them
        const mayFire = (hooksList: GhaHook[]) => hooksList.filter(hook =>
            hook.push_trigger_conditions !== undefined && couldFire(hook.push_trigger_conditions, branch, pusher));
        try {
            if (!await onPush.hasHooksForBranch(repoFullName, defaultBranch)) {
                // for a push to the default branch the snapshot is empty, so this only serves later pushes
                await loadDefaultBranchOnDemand(context, repoFullName, defaultBranch,
                    branch === defaultBranch ? payload.after : undefined);
            }
            if (branch === defaultBranch) {
                const owner = payload.repository.owner?.login;
                const possible = mayFire(trustedSnapshot);
                if (possible.length === 0 || !owner) {
                    return none;
                }
                const kept = await directPush.dropNewerThanBefore(context.octokit, owner, payload.repository.name,
                    groupByPrefix(possible), payload.before, payload.after);
                // a push to the default branch never uses drafts
                return {...none, candidates: [...kept.values()].flat().map(hook => ({hook, config: "trusted" as const}))};
            }
            const trusted = mayFire(await onPush.findTrustedHooks(repoFullName, defaultBranch));
            const owner = payload.repository.owner?.login;
            if (!owner) {
                return {...none, candidates: trusted.map(hook => ({hook, config: "trusted" as const}))};
            }
            const trustedCandidates = trusted.map(hook => ({hook, config: "trusted" as const}));
            // drafts are optional: a failure while building them never costs the push its trusted hooks
            let draftCandidates: Awaited<ReturnType<OnPush["buildDraftCandidates"]>>;
            try {
                const hooksFileName = await getHooksFileNameFromConfig(context, repoFullName);
                draftCandidates = await onPush.buildDraftCandidates(context.octokit, owner,
                    payload.repository.name, defaultBranch, branch, payload.after, hooksFileName, ghaLoader);
            } catch (e) {
                app.log.warn(e, `Failed to build draft onPush hooks for push ${payload.after} to ${branch} in repo ${repoFullName}. Only trusted onPush hooks will be evaluated`);
                return {...none, candidates: trustedCandidates};
            }
            const {drafts, overriddenPaths, annotations} = draftCandidates;
            // a branch never removes trusted hooks: the default branch's version of every hook always runs,
            // and the branch's edited hooks run in addition as drafts
            return {
                candidates: [
                    ...trustedCandidates,
                    ...mayFire(drafts).map(hook => ({hook, config: "draft" as const})),
                ],
                draftAnnotations: annotations,
                overriddenPaths,
            };
        } catch (e) {
            app.log.error(e, `Failed to find onPush hooks for push ${payload.after} to ${branch} in repo ${repoFullName}. No onPush hooks will be triggered`);
            return none;
        }
    }

    /**
     * Default branches whose on-demand load found no hooks, keyed by repo and branch, with the head sha that was
     * loaded. A repo without hooks would otherwise clone its default branch on every push. Pushes to the default
     * branch pass their own head, so a moved head is loaded again.
     */
    const emptyDefaultBranchLoads = new Map<string, string>();

    async function loadDefaultBranchOnDemand(context: PushContext, repoFullName: string, defaultBranch: string,
                                             knownHeadSha: string | undefined) {
        const key = `${repoFullName}\u0000${defaultBranch}`;
        const cachedSha = emptyDefaultBranchLoads.get(key);
        if (cachedSha !== undefined && (knownHeadSha === undefined || knownHeadSha === cachedSha)) {
            app.log.debug(`Default branch ${defaultBranch} of ${repoFullName} had no hooks at ${cachedSha}; not loading it again`);
            return;
        }
        let headSha = knownHeadSha;
        const owner = context.payload.repository.owner?.login;
        if (headSha === undefined && owner) {
            try {
                const {data} = await context.octokit.rest.repos.getBranch({owner, repo: context.payload.repository.name, branch: defaultBranch});
                headSha = data.commit.sha;
            } catch (e) {
                app.log.warn(e, `Failed to get the head of default branch ${defaultBranch} in ${repoFullName}; loading it without caching the result`);
            }
        }
        const hooksFileName = await getHooksFileNameFromConfig(context, repoFullName);
        await ghaLoader.loadAllGhaYamlForBranchIfNew(context.octokit, repoFullName, defaultBranch, hooksFileName);
        app.log.info(`Loaded gha hooks of default branch ${defaultBranch} in repo ${repoFullName} for onPush hooks`);
        if (headSha !== undefined && !await onPush.hasHooksForBranch(repoFullName, defaultBranch)) {
            emptyDefaultBranchLoads.set(key, headSha);
        } else {
            emptyDefaultBranchLoads.delete(key);
        }
    }

    async function triggerOnPushHooks(context: PushContext, repoFullName: string, branch: string, pusher: string,
                                      {candidates, draftAnnotations, overriddenPaths}: OnPushCandidates, workflowFileExtension: string, lookups: PushLookups) {
        const payload = context.payload;
        const owner = payload.repository.owner?.login;
        if (!owner) {
            app.log.warn(`Push payload for ${repoFullName} has no repository owner. No onPush hooks will be triggered`);
            return;
        }
        const repo = payload.repository.name;
        const after = payload.after;
        // loop guard: a push made by this app never triggers onPush hooks
        if (pusher === await getAppBotLogin()) {
            app.log.info(`Push ${after} to ${branch} in ${repoFullName} was made by the app itself. No onPush hooks will be triggered`);
            return;
        }
        const {files, messages} = await lookups.changes(owner, repo);
        // a removed or invalid hooks file leaves no candidate behind, but its change still makes the PR lookup lag
        const hookFilesChanged = directPush.touchesHookFiles(groupByPrefix(candidates.map(c => c.hook)), files)
            || files.some(file => overriddenPaths.has(file));
        if (await lookups.isPullRequestMerge(owner, repo, branch, hookFilesChanged)) {
            app.log.info(`Push ${after} to ${branch} in ${repoFullName} is a pull request merge. No onPush hooks will be triggered`);
            return;
        }
        const facts: PushFacts = {branch, pusher, files, messages};
        const target = {number: null, head: {sha: after}, base: {repo: {name: repo, owner: {login: owner}}}};
        const ctx = pushDispatchContext(payload, owner, repo, branch, pusher);
        await dispatchOnPushHooks(context.octokit, repoFullName, target, ctx, "trusted",
            candidates.filter(c => c.config === "trusted"), facts, workflowFileExtension);
        if (draftAnnotations.length > 0) {
            // invalid hooks files on the branch: report them on the draft check; no draft runs for this push
            const check = await checks.createPRCheck(context.octokit, target, "onPush", after, "push", "draft",
                "Invalid hooks files on this branch; no draft hooks ran for this push.");
            if (check.checkRunId === 0) {
                app.log.warn(`Failed to create ${check.checkName} check for push ${after} to ${branch} in repo ${repoFullName}`);
                return;
            }
            await checks.updatePRCheckWithAnnotations(context.octokit, target, check, draftAnnotations);
            return;
        }
        await dispatchOnPushHooks(context.octokit, repoFullName, target, ctx, "draft",
            candidates.filter(c => c.config === "draft"), facts, workflowFileExtension);
    }

    /** Evaluates one config's candidates; fired hooks get one check (reasons in output.text) and are dispatched. */
    async function dispatchOnPushHooks(octokit: InstanceType<typeof ProbotOctokit>, repoFullName: string,
                                       target: Parameters<GhaChecks["createPRCheck"]>[1], ctx: DispatchContext,
                                       config: HookConfig, candidates: PushCandidate[], facts: PushFacts, workflowFileExtension: string) {
        if (candidates.length === 0) {
            return;
        }
        const after = ctx.headSha;
        const evaluation = onPush.evaluate(candidates, facts);
        const reasons = onPush.formatReasons(evaluation, config);
        if (evaluation.fired.length === 0) {
            app.log.info(`No ${config} onPush hooks matched push ${after} to ${facts.branch} in ${repoFullName}:\n${reasons}`);
            return;
        }
        // a redelivered push whose fired hooks were all claimed already must not add a second (green) check
        const firedPrefixes = [...new Set(evaluation.fired.map(({candidate}) => candidate.hook.pipeline_unique_prefix))];
        let allClaimed = false;
        try {
            allClaimed = await onPush.allClaimed(repoFullName, facts.branch, after, config, firedPrefixes);
        } catch (e) {
            // not fatal: claimRun still dedupes every run
            app.log.warn(e, `Failed to look up claimed ${config} onPush runs for push ${after} to ${facts.branch} in repo ${repoFullName}`);
        }
        if (allClaimed) {
            app.log.info(`All ${config} onPush hooks fired by push ${after} to ${facts.branch} in ${repoFullName} were already triggered by an earlier delivery; no new check`);
            return;
        }
        const check = await checks.createPRCheck(octokit, target, "onPush", after, "push", config, reasons);
        if (check.checkRunId === 0) {
            app.log.warn(`Failed to create ${check.checkName} check for push ${after} to ${facts.branch} in repo ${repoFullName}`);
            return;
        }
        const firedHooks = new Set(evaluation.fired.map(({candidate}) => candidate.hook));
        const triggeredWorkflows = await hooks.runWorkflowForContext(octokit, {...ctx, hookConfig: config}, firedHooks,
            check.checkRunId, undefined, workflowFileExtension);
        await reportTriggeredWorkflows(octokit, target, check, "onPush", after, triggeredWorkflows,
            "Already triggered by an earlier delivery of this push.");
    }

    async function reloadHooksOnPush(context: PushContext, repoFullName: string) {
        const changedFiles = context.payload.commits.flatMap((commit) => [...(commit.added ?? []), ...(commit.modified ?? []), ...(commit.removed ?? [])]);
        let configFileChanged = false;
        for (const file of changedFiles) {
            if (file.endsWith(APP_CONFIG_FILE)) {
                configFileChanged = true;
                break;
            }
        }
        const ref = context.payload.ref;
        const branchName = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
        let reloadConfig = false;
        if (configFileChanged) {
            if (ref.startsWith("refs/heads/") && branchName) {
                if (branchName === "master" || branchName === "main") {
                    reloadConfig = true;
                    app.log.info(`Config file ${APP_CONFIG_FILE} changed in push for branch ${branchName}`);
                }
            }
        }
        const ghaHooksFileName = await getHooksFileNameFromConfig(context, repoFullName, reloadConfig);
        let changedHooksFiles = false;
        for (const file of changedFiles) {
            if (file.endsWith(ghaHooksFileName)) {
                changedHooksFiles = true;
                break;
            }
        }
        if (changedHooksFiles) {
            if (ref.startsWith("refs/heads/") && branchName) {
                // Check if branch already exists in database
                const branchHooksCount = await ghaLoader.countHooksForBranch(repoFullName, branchName);
                if (branchHooksCount > 0) {
                    // Branch exists in DB, load hooks incrementally from commits
                    await ghaLoader.loadGhaHooksFromCommits(context.octokit, repoFullName, branchName, ghaHooksFileName, context.payload.commits, context.payload.after);
                    app.log.info(`Load hooks from ${context.payload.commits.map(commit => commit.id).join(',')} commits for branch ${branchName} in repo ${repoFullName} completed`);
                } else {
                    app.log.info(`Branch ${branchName} does not exist in db for repo ${repoFullName}. No hooks will be loaded from push.`);
                }
            } else {
                app.log.info(`Push is for ref ${ref} that is not a branch`);
            }
        } else {
            app.log.info(`No ${ghaHooksFileName} files changed in push`);
        }
    }

    async function triggerDirectPushHooks(context: PushContext, repoFullName: string, branch: string, pusher: string, snapshot: Map<string, GhaHook[]>, workflowFileExtension: string, lookups: PushLookups) {
        const payload = context.payload;
        const owner = payload.repository.owner?.login;
        if (!owner) {
            app.log.warn(`Push payload for ${repoFullName} has no repository owner. No direct push hooks will be triggered`);
            return;
        }
        const repo = payload.repository.name;
        const after = payload.after;
        snapshot = await directPush.dropNewerThanBefore(context.octokit, owner, repo, snapshot, payload.before, after);
        if (snapshot.size === 0) {
            app.log.info(`No direct push hooks of ${branch} in ${repoFullName} were loaded at or before ${payload.before}. No direct push hooks will be triggered`);
            return;
        }
        // changes are collected before the PR lookup: whether a candidate's hooks file changed decides the retries
        const {files, messages} = await lookups.changes(owner, repo);
        // A self-merged PR that changes a hooks file must not be dispatched here with the old params (dedupe
        // would then block the PR path), so the lookup is retried when a candidate's hooks file changed.
        const prMerge = await lookups.isPullRequestMerge(owner, repo, branch, directPush.touchesHookFiles(snapshot, files));
        if (prMerge) {
            app.log.info(`Push ${after} to ${branch} in ${repoFullName} is a pull request merge. No direct push hooks will be triggered`);
            return;
        }
        const triggeredHooks = directPush.filter(snapshot, files, messages);
        if (triggeredHooks.size === 0) {
            app.log.info(`No direct push hooks matched push ${after} to ${branch} in ${repoFullName}`);
            return;
        }
        // the hooks come from the pushed branch itself, so they count only if that branch needs review to change
        const trust = await baseBranchTrust.check(context.octokit, owner, repo, branch, payload.repository.default_branch);
        if (!trust.trusted) {
            app.log.warn(`Push ${after} to untrusted branch ${branch} in ${repoFullName} (${trust.reason}); `
                + `no direct push hooks will be triggered`);
            return;
        }
        const target = {number: null, head: {sha: after}, base: {repo: {name: repo, owner: {login: owner}}}};
        const pushCheck = await checks.createPRCheck(context.octokit, target, "onBranchMerge", after, "push");
        if (pushCheck.checkRunId === 0) {
            app.log.warn(`Failed to create ${PRCheckName.PushStatus} check for push ${after} to ${branch} in repo ${repoFullName}`);
            return;
        }
        const ctx = pushDispatchContext(payload, owner, repo, branch, pusher);
        const triggeredWorkflows = await hooks.runWorkflowForContext(context.octokit, ctx, triggeredHooks, pushCheck.checkRunId, undefined, workflowFileExtension);
        await reportTriggeredWorkflows(context.octokit, target, pushCheck, "onBranchMerge", after, triggeredWorkflows,
            "Already triggered by the pull request merge; see pr-merge.");
    }

    /** Reports dispatch results on the PR/push check. Deduped entries were dispatched by the other path and are ignored. */
    async function reportTriggeredWorkflows(octokit: InstanceType<typeof ProbotOctokit>,
                                            target: Parameters<GhaChecks["updatePRCheckNoPipelinesTriggered"]>[1],
                                            prCheck: Awaited<ReturnType<GhaChecks["createPRCheck"]>>,
                                            hookType: HookType,
                                            mergeCommitSha: string,
                                            triggeredWorkflows: TriggeredWorkflow[],
                                            allDedupedSummary: string) {
        const dispatched = triggeredWorkflows.filter(workflow => !workflow.deduped);
        for (const workflow of dispatched) {
            if (workflow.error) {
                await checks.createWorkflowRunCheckErrored(octokit, target, hookType, mergeCommitSha, workflow);
            }
        }
        if (triggeredWorkflows.length === 0) {
            await checks.updatePRCheckNoPipelinesTriggered(octokit, target, prCheck);
        } else if (dispatched.length === 0) {
            await checks.updatePRCheckNoPipelinesTriggered(octokit, target, prCheck, allDedupedSummary);
        } else if (dispatched.every(workflow => workflow.error)) {
            await checks.updatePRCheckForAllErroredPipelines(octokit, target, prCheck, dispatched);
        } else {
            await checks.updatePRCheckForTriggeredPipelines(octokit, target, prCheck);
        }
    }

    app.on("pull_request.labeled", async (context) => {
        app.log.info(`Pull request labeled event received for ${context.payload.pull_request.number} and label ${context.payload.label?.name}`);
        if (context.payload.label?.name === "gha-conductor:load") {
            app.log.info("Force reload gha yaml's in repo started");
            const ghaHooksFileName = await getHooksFileNameFromConfig(context, context.payload.repository.full_name, true);
            await ghaLoader.loadAllGhaHooksFromRepo(context.octokit, context.payload.repository.full_name, context.payload.pull_request.base.ref, ghaHooksFileName);
            app.log.info("Force reload gha yaml's in repo done");
        }
    });

    async function determineIsPRMergeable(octokit: InstanceType<typeof ProbotOctokit>, pull_request: {
        mergeable?: boolean | null,
        merge_commit_sha?: string | null,
        merged?: boolean | null,
        number: number
    }, owner: string, repo: string) {
        let mergeable = pull_request.mergeable ?? null;
        let merge_commit_sha = pull_request.merge_commit_sha ?? null;
        if (mergeable === null && !pull_request.merged) {
            app.log.info(`PR #${pull_request.number} mergeability is null`);
            let i = 0;
            while (i < 5 && mergeable === null) {
                await new Promise(r => setTimeout(r, 2000));
                const resp = await octokit.rest.pulls.get(
                    {
                        owner: owner,
                        repo: repo,
                        pull_number: pull_request.number
                    }
                );
                app.log.debug(`PR #${pull_request.number} mergeability is ${resp.data.mergeable}`);
                i++;
                mergeable = resp.data.mergeable;
                merge_commit_sha = resp.data.merge_commit_sha;
            }
            if (mergeable === null || merge_commit_sha === null) {
                app.log.warn(`PR mergeability is still not determined after ${i} attempts or merge_commit_sha is null`);
            }
        }
        return {mergeable, merge_commit_sha};
    }

    /**
     * An open PR's own hooks files are unreviewed, so its hooks always come from the base branch
     * (see Hooks.filterTriggeredHooks). Logs and reports the hooks files it changes; a merged PR's are in use.
     */
    async function reportPRHooksNotApplied(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                                           pr: { number: number; head: { sha: string }; base: { ref: string } },
                                           hookType: HookType, hookFilesModified: Set<string>): Promise<void> {
        if (hookType === "onBranchMerge" || hookFilesModified.size === 0) {
            return;
        }
        const files = [...hookFilesModified];
        app.log.warn(`PR #${pr.number} in ${owner}/${repo} changes hooks files ${JSON.stringify(files)}; `
            + `${hookType} hooks run as defined on base branch ${pr.base.ref}, the PR's changes are not applied`);
        await checks.createPRHooksNotAppliedCheck(octokit, owner, repo, pr.head.sha, pr.base.ref, hookType, files);
    }

    /**
     * A PR can target any branch its author can push to, so its base branch's hooks are used only if that branch is
     * the default branch or requires PR review (see BaseBranchTrustChecker). Otherwise logs, posts a neutral
     * pr-hooks-untrusted-base check and returns false: no hooks of this hook type run for the PR.
     */
    async function isBaseBranchTrusted(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                                       pr: { number: number; head: { sha: string }; base: { ref: string } },
                                       defaultBranch: string, hookType: HookType): Promise<boolean> {
        const {trusted, reason} = await baseBranchTrust.check(octokit, owner, repo, pr.base.ref, defaultBranch);
        if (trusted) {
            app.log.debug(`Base branch ${pr.base.ref} of PR #${pr.number} in ${owner}/${repo} is trusted: ${reason}`);
            return true;
        }
        app.log.warn(`PR #${pr.number} in ${owner}/${repo} targets untrusted base branch ${pr.base.ref} (${reason}); `
            + `no ${hookType} hooks will be triggered`);
        await checks.createPRHooksUntrustedBaseCheck(octokit, owner, repo, pr.head.sha, pr.base.ref, hookType, reason);
        return false;
    }

    /** Informational onpush-replay check for onPush hooks changed in a PR that target its base branch. Never throws. */
    async function replayChangedOnPushHooks(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                                            baseBranch: string, headSha: string, changedHooks: GhaHook[]): Promise<void> {
        try {
            const matching = changedHooks.filter(h => h.hook === "onPush"
                && h.push_trigger_conditions?.branchMatchesAny.some(p => minimatch(baseBranch, p, {dot: true})));
            if (matching.length === 0) {
                return;
            }
            const summary = await pushReplay.replay(octokit, owner, repo, baseBranch, matching);
            await pushReplay.createCheck(octokit, owner, repo, headSha, summary);
        } catch (error) {
            app.log.error(error, `onPush replay failed for ${owner}/${repo}@${headSha}`);
        }
    }

    app.on(["pull_request.opened", "pull_request.synchronize", "pull_request.closed", "pull_request.edited"], async (context) => {
        const pr = context.payload.pull_request;
        if (!hasBaseRepoOwner(pr)) {
            app.log.warn(`PR #${pr.number} payload has no base repo owner. No hooks will be triggered`);
            return;
        }
        const pullNumber = pr.number;
        const owner = context.payload.repository.owner.login;
        const repo = context.payload.repository.name;
        const repo_full_name = context.payload.repository.full_name;
        app.log.info(`PR handler called for ${pr.number} and action ${context.payload.action}`);
        // if pull request edited but changes doesn't contain base branch changes then skip all hooks
        if (context.payload.action === "edited") {
            const changes = context.payload.changes;
            if (changes && changes.base && changes.base.ref && changes.base.ref.from) {
                const baseBranch = changes.base.ref.from;
                const newBaseBranch = pr.base.ref;
                app.log.info(`PR base branch was changed from ${baseBranch} to ${newBaseBranch}. Reevaluating hooks`);
                const ghaHooksFileName = await getHooksFileNameFromConfig(context, context.payload.repository.full_name);
                await ghaLoader.loadAllGhaYamlForBranchIfNew(context.octokit, repo_full_name, newBaseBranch, ghaHooksFileName);
            } else {
                app.log.info("PR base branch was not changed. No hooks will be triggered");
                return;
            }
        }
        let {mergeable, merge_commit_sha} = await determineIsPRMergeable(context.octokit, pr, owner, repo);
        if (merge_commit_sha === null) {
            merge_commit_sha = pr.head.sha;
        }
        if (!mergeable && !pr.merged) {
            app.log.info(`PR #${pr.number} is not mergeable. No hooks will be triggered`);
            return;
        }
        const baseBranch = pr.base.ref;
        app.log.info("PR base branch is " + baseBranch);
        // if PR is from forked repo then skip all hooks
        if (pr.head.repo && pr.head.repo.fork) {
            app.log.info("PR is from forked repo. No hooks will be triggered");
            // add comment to PR
            const comment = context.issue({
                body: "PR is from forked repo. No hooks will be triggered."
            });
            await context.octokit.rest.issues.createComment(comment);
            return;
        }
        const numOfChangedFiles = pr.changed_files ?? 0;
        if (numOfChangedFiles > 0) {
            const ghaHooksFileName = await getHooksFileNameFromConfig(context, context.payload.repository.full_name);
            // Ensure the base branch's cached hooks reflect its current HEAD before evaluating which
            // hooks this event should trigger. This is a no-op when the cache is already fresh, and
            // self-heals a branch whose cache went stale because an earlier push webhook for it was
            // missed - most importantly right before onBranchMerge hooks are evaluated at merge time.
            if (context.payload.action === "opened" || (context.payload.action === "closed" && pr.merged)) {
                await ghaLoader.loadAllGhaYamlForBranchIfNew(context.octokit, repo_full_name, baseBranch, ghaHooksFileName);
                app.log.info(`Ensured gha hooks for base branch ${baseBranch} are up to date`);
            }
            const eventType = context.payload.action;
            const hookType = Hooks.mapEventTypeToHook(eventType, pr.merged ?? null);
            // onBranchMerge too: a merge into a base that needs no review merges unreviewed hooks, which would then run
            if (!await isBaseBranchTrusted(context.octokit, owner, repo, pr, context.payload.repository.default_branch, hookType)) {
                return;
            }
            let changedFilesResp = [];
            try {
                changedFilesResp = await context.octokit.paginate(context.octokit.rest.pulls.listFiles, {
                    owner: owner,
                    repo: repo,
                    pull_number: pullNumber
                });
            } catch (e) {
                app.log.error(e, `Failed to get changed files for PR ${pullNumber} in repo ${repo_full_name}`);
                return;
            }
            const changedFiles = changedFilesResp.map((file) => file.filename);
            app.log.debug(`PR changed files are ${JSON.stringify(changedFiles)}`);
            const prCheck = await checks.createPRCheck(context.octokit, pr, hookType, merge_commit_sha);
            if (prCheck.checkRunId === 0) {
                app.log.warn(`Failed to create PR check for ${hookType} in repo ${repo_full_name} for PR ${pullNumber}`);
                return;
            }
            const annotationsForCheck = await ghaLoader.validateGhaYamlFiles(context.octokit, ghaHooksFileName, changedFilesResp);
            if (annotationsForCheck.length > 0) {
                await checks.updatePRCheckWithAnnotations(context.octokit, pr, prCheck, annotationsForCheck);
                return;
            }
            const hooksChangedInPR = await ghaLoader.loadGhaHooks(context.octokit, ghaHooksFileName, changedFilesResp);
            await reportPRHooksNotApplied(context.octokit, owner, repo, pr, hookType, hooksChangedInPR.hookFilesModified);
            const triggeredHooks = await hooks.filterTriggeredHooks(repo_full_name, hookType, changedFiles, baseBranch, hooksChangedInPR);
            const workflowFileExtension = await getValueFromConfig(context, repo_full_name, "workflow_file_extension");
            const triggeredWorkflows = await hooks.runWorkflow(context.octokit, pr, context.payload.action, triggeredHooks, merge_commit_sha, prCheck.checkRunId, undefined, workflowFileExtension);
            await reportTriggeredWorkflows(context.octokit, pr, prCheck, hookType, merge_commit_sha, triggeredWorkflows,
                "Already triggered by a direct push of this commit; see push-status.");
            // Last, so the slower replay never delays dispatch or the pr-status update.
            if (context.payload.action === "opened" || context.payload.action === "synchronize") {
                await replayChangedOnPushHooks(context.octokit, owner, repo, baseBranch, pr.head.sha, hooksChangedInPR.hooks);
            }
        } else {
            app.log.info("No files changed in PR. No hooks will be triggered");
        }
    });

    app.on("pull_request.reopened", async (context) => {
        app.log.info(`Pull request reopened event received for ${context.payload.pull_request.number}`);
        const pr = context.payload.pull_request;
        const prNumber = pr.number;
        const owner = context.payload.repository.owner.login;
        const repo = context.payload.repository.name;
        const {mergeable} = await determineIsPRMergeable(context.octokit, pr, owner, repo);
        if (!mergeable) {
            app.log.info(`PR #${prNumber} is not mergeable. No hooks will be triggered`);
            return;
        }
        // if PR is from forked repo then skip all hooks
        if (pr.head.repo && pr.head.repo.fork) {
            app.log.info(`PR #${prNumber} is from forked repo. No hooks will be triggered`);
            const comment = context.issue({
                body: "PR is from forked repo. No hooks will be triggered."
            });
            await context.octokit.rest.issues.createComment(comment);
            return;
        }
        // if PR doesn't have any changed files then skip all hooks
        const numOfChangedFiles = pr.changed_files;
        if (numOfChangedFiles === 0) {
            app.log.info(`PR #${prNumber} doesn't have any changed files. No hooks will be triggered`);
            return;
        }
        // if PR is reopened, we need to identify existing pr-status check and re-run all workflows
        const prStatusCheckId = await checks.findPRStatusCheckIdForCommit(context.octokit, owner, repo, pr.head.sha);
        if (prStatusCheckId == undefined) {
            app.log.warn(`No ${PRCheckName.PRStatus} check found for PR #${prNumber}`);
            return;
        }
        await checks.triggerReRunPRCheck(context.octokit, {
            check_run_id: prStatusCheckId,
            owner: owner,
            repo: repo,
            requested_action_identifier: PRCheckAction.ReRun
        });
    });

    app.on("workflow_job", async (context) => {
        const payload = context.payload;
        app.log.info(`workflow_job.${payload.action} event received for ${payload.workflow_job.name}`);
        const workflowJob = payload.workflow_job;
        // the payload's run_id is the run's id; no need to read the run back, which 404s for a second or two after
        // GitHub creates it, exactly when the queued event arrives
        if (workflowJob.run_id) {
            try {
                switch (payload.action) {
                    case "queued":
                        await checks.updateWorkflowRunCheckQueued(context.octokit, payload as WorkflowJobQueuedEvent);
                        break;
                    case "in_progress":
                        await checks.updateWorkflowRunCheckInProgress(context.octokit, payload as WorkflowJobInProgressEvent);
                        await checks.updatePRStatusCheckInProgress(context.octokit, payload as WorkflowJobInProgressEvent);
                        break;
                    default:
                        await checks.updateWorkflowRunCheckCompleted(context.octokit, payload as WorkflowJobCompletedEvent);
                        await checks.updatePRStatusCheckCompleted(context.octokit, payload as WorkflowJobCompletedEvent);
                        break;
                }
            } catch (e) {
                app.log.error(e, `Failed to handle workflow_job.${payload.action} for ${workflowJob.name} (run ${workflowJob.run_id}) in repo ${payload.repository.full_name}`);
            }
        }
    });

    app.on(["check_run.requested_action"], async (context) => {
        const identifier = context.payload.requested_action?.identifier;
        app.log.info(`check_run.requested_action event received for ${context.payload.check_run.name} with identifier ${identifier}`);
        if (identifier === PRCheckAction.SyncStatus) {
            await checks.syncPRCheckStatus(context.octokit, {
                check_run_id: context.payload.check_run.id,
                owner: context.payload.repository.owner.login,
                repo: context.payload.repository.name
            });
        } else if (identifier === PRCheckAction.ReRun || identifier === PRCheckAction.ReRunFailed) {
            await checks.triggerReRunPRCheck(context.octokit, {
                check_run_id: context.payload.check_run.id,
                owner: context.payload.repository.owner.login,
                repo: context.payload.repository.name,
                requested_action_identifier: identifier
            });
        }
    });

    app.on(["check_run.rerequested"], async (context) => {
        const checkRun = context.payload.check_run;
        app.log.info(`check_run.rerequested event received for ${checkRun.name} with status ${checkRun.status}`);
        if ((<any>Object).values(PRCheckName).includes(checkRun.name)) {
            await checks.triggerReRunPRCheck(context.octokit, {
                check_run_id: context.payload.check_run.id,
                owner: context.payload.repository.owner.login,
                repo: context.payload.repository.name,
                requested_action_identifier: PRCheckAction.ReRunFailed
            });
        } else {
            await checks.triggerReRunWorkflowRunCheck(context.octokit, context.payload as CheckRunRerequestedEvent);
        }
    });

    app.on(["check_suite.rerequested"], async (context) => {
        app.log.info(`check_suite.rerequested event received for ${context.payload.check_suite.id}`);
        // get all check runs for this check suite
        try {
            const checkRuns = await context.octokit.paginate(context.octokit.rest.checks.listForSuite, {
                owner: context.payload.repository.owner.login,
                repo: context.payload.repository.name,
                check_suite_id: context.payload.check_suite.id
            });
            for (const checkRun of checkRuns) {
                if ((<any>Object).values(PRCheckName).includes(checkRun.name)) {
                    await checks.triggerReRunPRCheck(context.octokit, {
                        check_run_id: githubId(checkRun.id),
                        owner: context.payload.repository.owner.login,
                        repo: context.payload.repository.name,
                        requested_action_identifier: PRCheckAction.ReRun
                    });
                }
            }
        } catch (e) {
            app.log.error(e, `Failed to get check runs for check suite ${context.payload.check_suite.id} in repo ${context.payload.repository.full_name}`);
        }
    });

    function tokeniseCommand(command: string): string[] {
        let matches
        const output: string[] = []
        while ((matches = TOKENISE_REGEX.exec(command))) {
            output.push(matches[0])
        }
        return output
    }

    app.on(["issue_comment.created", "issue_comment.edited"], async (context) => {
        app.log.info(`Issue comment created/edited event received for ${context.payload.issue.number}`);
        const issueComment = context.payload.comment;
        // check that the comment is not from a bot
        const commenter = issueComment.user;
        if (!commenter) {
            app.log.debug('The comment author is unknown (deleted user), ignoring.')
            return
        }
        if (commenter.type === 'Bot') {
            app.log.debug('The comment is from a bot, ignoring.')
            return
        }
        // check that the comment is on PR and not an issue
        const isPullRequest = 'pull_request' in context.payload.issue
        if (!isPullRequest) {
            app.log.debug('The comment is not on a PR, ignoring.')
            return
        }
        // check that PR is not merged
        const merged_at = context.payload.issue.pull_request?.merged_at
        if (merged_at) {
            app.log.debug('The PR is merged, ignoring.')
            return
        }
        const owner = context.payload.repository.owner.login;
        const repo = context.payload.repository.name;
        // check that the comment is from a user with write permissions
        try {
            const permissions = await context.octokit.rest.repos.getCollaboratorPermissionLevel({
                owner: owner,
                repo: repo,
                username: commenter.login
            })
            app.log.debug(`Permissions for ${commenter.login} in ${context.payload.repository.full_name} are ${permissions.data.permission}`)
            if (permissions.data.permission !== 'write' && permissions.data.permission !== 'admin') {
                app.log.debug('The comment is from a user without write permissions, ignoring.')
                return
            }
        } catch (e) {
            app.log.error(e, `Failed to get permissions for ${commenter.login} in ${context.payload.repository.full_name}`)
            return
        }
        // check that is not from forked repo
        const prNumber = context.payload.issue.number
        let pr = null
        try {
            const response = await context.octokit.rest.pulls.get({
                owner: context.payload.repository.owner.login,
                repo: context.payload.repository.name,
                pull_number: prNumber
            })
            pr = response.data
        } catch (e) {
            app.log.error(e, `Failed to get PR ${prNumber} from ${context.payload.repository.full_name}`)
            return
        }
        if (pr.head.repo && pr.head.repo.fork) {
            app.log.debug('The comment is from a forked repo, ignoring.')
            return
        }
        // check that the comment is not on a closed PR
        if (pr.state === 'closed') {
            app.log.debug('The comment is on a closed PR, ignoring.')
            return
        }
        const commentBody = issueComment.body;
        // Check if the first line of the comment is a slash command
        const firstLine = commentBody.split(/\r?\n/)[0].trim()
        if (firstLine.length < 2 || firstLine.charAt(0) != '/') {
            app.log.debug('The first line of the comment is not a valid slash command.')
            return
        }
        // Tokenise the first line (minus the leading slash)
        const commandTokens = tokeniseCommand(firstLine.slice(1))
        app.log.debug(`Command tokens: ${inspect(commandTokens)}`)
        // At this point, we have a valid slash command
        // Add the "eyes" reaction to the comment
        try {
            await context.octokit.rest.reactions.createForIssueComment({
                owner: owner,
                repo: repo,
                comment_id: issueComment.id,
                content: 'eyes'
            })
        } catch (e) {
            app.log.error(e, `Failed to add "eyes" reaction to comment ${issueComment.id} in ${context.payload.repository.full_name}`)
        }
        const numOfChangedFiles = pr.changed_files;
        if (numOfChangedFiles > 0) {
            const repo_full_name = context.payload.repository.full_name;
            let changedFilesResp = [];
            try {
                changedFilesResp = await context.octokit.paginate(context.octokit.rest.pulls.listFiles, {
                    owner: owner,
                    repo: repo,
                    pull_number: prNumber
                });
            } catch (e) {
                app.log.error(e, `Failed to get changed files for PR ${prNumber} in repo ${repo_full_name}`);
                return;
            }
            const changedFiles = changedFilesResp.map((file) => file.filename);
            app.log.info(`PR changed files are ${JSON.stringify(changedFiles)}`);
            let merge_commit_sha = pr.merge_commit_sha;
            if (merge_commit_sha === null) {
                merge_commit_sha = pr.head.sha;
            }
            const hookType = "onSlashCommand"
            if (!await isBaseBranchTrusted(context.octokit, owner, repo, pr, context.payload.repository.default_branch, hookType)) {
                await reply.replyToCommentWithReactionAndComment(context,
                    `No pipelines triggered: base branch \`${pr.base.ref}\` is untrusted. See the pr-hooks-untrusted-base check.`, 'confused');
                return;
            }
            const prCheck = await checks.createPRCheck(context.octokit, pr, hookType, merge_commit_sha);
            if (prCheck.checkRunId === 0) {
                app.log.warn(`Failed to create PR check for ${hookType} in repo ${repo_full_name} for PR ${prNumber}`);
                return;
            }
            const ghaHooksFileName = await getHooksFileNameFromConfig(context, repo_full_name);
            const hooksChangedInPR = await ghaLoader.loadGhaHooks(context.octokit, ghaHooksFileName, changedFilesResp);
            await reportPRHooksNotApplied(context.octokit, owner, repo, pr, hookType, hooksChangedInPR.hookFilesModified);
            const baseBranch = pr.base.ref;
            const command = commandTokens[0]
            const triggeredHooks = await hooks.filterTriggeredHooks(repo_full_name, hookType, changedFiles, baseBranch, hooksChangedInPR, command);
            const workflowFileExtension = await getValueFromConfig(context, repo_full_name, "workflow_file_extension");
            const triggeredWorkflows = await hooks.runWorkflow(context.octokit, pr, context.payload.action, triggeredHooks, merge_commit_sha, prCheck.checkRunId, commandTokens, workflowFileExtension);
            for (const triggeredWorkflow of triggeredWorkflows) {
                if (triggeredWorkflow.error) {
                    await checks.createWorkflowRunCheckErrored(context.octokit, pr, hookType, merge_commit_sha, triggeredWorkflow);
                }
            }
            const allTriggeredHasError = triggeredWorkflows.every(workflow => workflow.error);
            if (triggeredWorkflows.length === 0) {
                const checkRunUrl = await checks.updatePRCheckNoPipelinesTriggered(context.octokit, pr, prCheck);
                await reply.replyToCommentWithReactionAndComment(context, `🫤No pipelines triggered. [Check](${checkRunUrl})`, '+1');
            } else if (allTriggeredHasError) {
                const checkRunUrl = await checks.updatePRCheckForAllErroredPipelines(context.octokit, pr, prCheck, triggeredWorkflows);
                await reply.replyToCommentWithReactionAndComment(context, `❌All pipelines errored. [Check](${checkRunUrl})`, 'confused');
            } else {
                const checkRunUrl = await checks.updatePRCheckForTriggeredPipelines(context.octokit, pr, prCheck);
                await reply.replyToCommentWithReactionAndComment(context, `🏁Pipelines triggered. [Check](${checkRunUrl})`, 'rocket');
            }
        } else {
            app.log.info(`No files changed in PR ${prNumber}. No hooks will be triggered`);
            await reply.replyToCommentWithReactionAndComment(context, "No files changed in PR. No hooks will be triggered.", 'confused');
        }
    });
    // For more information on building apps:
    // https://probot.github.io/docs/

    // To get your app running against GitHub, see:
    // https://probot.github.io/docs/development/
};
