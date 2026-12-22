import {minimatch} from "minimatch";
import {Logger, ProbotOctokit} from "probot";
import type {RestEndpointMethodTypes} from "@octokit/plugin-rest-endpoint-methods";
import {HookType} from "./__generated__/_enums.js";
import db, {gha_hooks, gha_workflow_runs} from "./db/database.js";
import {DISPATCH_LOCK_TIMEOUTS, withAdvisoryLock} from "./db/locks.js";
import {GhaHook, TriggerEvent} from "./gha_loader.js";
import {GhaHooks} from "./__generated__/index.js";
import {load} from "js-yaml";
import {anyOf, not} from "@databases/pg-typed";

type workflowDispatchEventParameters = RestEndpointMethodTypes["actions"]["createWorkflowDispatch"]["parameters"];

type WorkflowDefinition = {
    name: string,
    on: {
        workflow_dispatch: {
            inputs: {
                [key: string]: {
                    default?: string,
                    required: boolean
                }
            }
        }
    }
}

export interface TriggeredWorkflow {
    name: string,
    inputs: any
    error?: string
    deduped?: boolean
}

/**
 * A run row marked failed with no bound workflow run comes from a failed dispatch and can never be re-run, so it
 * never blocks a retry. Unbound rows with no status (204 dispatch) still count as claimed.
 */
export function isFailedUnboundRun(r: { status?: string | null, conclusion?: string | null, workflow_run_id?: unknown }): boolean {
    return r.status === "completed" && r.conclusion === "failure" && r.workflow_run_id == null;
}

/** Where an onPush hook's config came from: the default branch (`trusted`) or the pushed branch's own unmerged files (`draft`). */
export type HookConfig = "trusted" | "draft";

export interface DispatchContext {
    owner: string;
    repo: string;
    defaultBranch: string;
    triggerEvent: TriggerEvent;
    prNumber: number | null;
    /** base branch on PR runs, pushed branch on push runs */
    branch: string;
    /** PIPELINE_NAME suffix and head_sha column */
    headSha: string;
    mergeCommitSha: string;
    /** common SERIALIZED_VARIABLES */
    variables: Record<string, string | number>;
    /** config source of onPush hooks, default "trusted"; draft runs always dispatch on `branch` */
    hookConfig?: HookConfig;
}

/**
 * Picks one hook per unique prefix: the first hook (in order) with a positive file matcher that matches
 * any of the changed files.
 */
export function matchHooksByFiles(groups: Map<string, GhaHook[]>, files: string[], log?: { info: (msg: string) => void }): Set<GhaHook> {
    const triggeredHooks = new Set<GhaHook>();
    groups.forEach((hooks) => {
        let matched = false;
        for (const hook of hooks) {
            if (matched) {
                break;
            }
            for (const file of files) {
                if (!hook.file_changes_matcher.startsWith("!") && minimatch(file, hook.file_changes_matcher, {dot: true})) {
                    log?.info(`File ${file} matches matcher ${hook.file_changes_matcher} for hook ${hook.pipeline_unique_prefix}`);
                    triggeredHooks.add(hook);
                    matched = true;
                }
            }
        }
    });
    return triggeredHooks;
}

export function mapToHook(hook: GhaHooks): GhaHook {
    return {
        branch: hook.branch,
        branch_head_sha: hook.branch_head_sha ? hook.branch_head_sha : undefined,
        destination_branch_matcher: hook.destination_branch_matcher,
        hook_name: hook.hook_name,
        pipeline_name: hook.pipeline_name,
        pipeline_params: hook.pipeline_params,
        pipeline_ref: hook.pipeline_ref ? hook.pipeline_ref : undefined,
        repo_full_name: hook.repo_full_name,
        shared_params: hook.shared_params,
        path_to_gha_yaml: hook.path_to_gha_yaml ? hook.path_to_gha_yaml : undefined,
        pipeline_unique_prefix: hook.pipeline_unique_prefix,
        file_changes_matcher: hook.file_changes_matcher,
        slash_command: hook.slash_command ? hook.slash_command : undefined,
        hook: hook.hook,
        push_trigger_conditions: hook.push_trigger_conditions ?? undefined,
        ...optionalList("direct_push_pushers", hook.direct_push_pushers),
        ...optionalList("direct_push_message_matchers", hook.direct_push_message_matchers),
    };
}

/** Postgres TEXT[] elements may be NULL; keeps the non-empty strings and omits the field when none remain. */
function optionalList<K extends string>(key: K, values: Array<string | null> | null): { [P in K]?: string[] } {
    const list = (values ?? []).filter((s): s is string => typeof s === "string" && s.length > 0);
    return (list.length > 0 ? {[key]: list} : {}) as { [P in K]?: string[] };
}

export class Hooks {

    log: Logger;

    constructor(log: Logger) {
        this.log = log;
    }

    async filterTriggeredHooks(repo_full_name: string, hookType: HookType,
                               files_changed: string[], baseBranch: string,
                               hooksChangedInPR: { hooks: GhaHook[]; hookFilesModified: Set<string> },
                               slashCommand?: string | undefined
    ): Promise<Set<GhaHook>> {
        this.log.info(`Filtering hooks for ${hookType} on branch ${baseBranch} in repo ${repo_full_name}`);
        const allHooks = new Map<string, GhaHook[]>();
        if (hookType === "onBranchMerge") {
            // a merged PR's hooks files are now part of the base branch, so its own hooks take their place
            const {hooks: hooksFromPR, hookFilesModified} = hooksChangedInPR;
            const mainHooks = await gha_hooks(db).find({
                repo_full_name: repo_full_name,
                branch: baseBranch,
                hook: hookType,
                destination_branch_matcher: baseBranch,
                path_to_gha_yaml: not(anyOf([...hookFilesModified])),
            }).all()
            const prHooks = hooksFromPR.filter((hook) => hook.hook === hookType && hook.destination_branch_matcher === baseBranch)
            this.mergeHooksFromDbWithPRHooksByUniquePrefix(mainHooks, prHooks, allHooks);
        } else if (hookType === "onSlashCommand") {
            if (!slashCommand) {
                this.log.error("Slash command hook type requires a slash command");
                return new Set<GhaHook>();
            }
            // an open PR's own hooks files are unreviewed: only the base branch's hooks run
            const mainHooks = await gha_hooks(db).find({
                repo_full_name: repo_full_name,
                branch: baseBranch,
                hook: hookType,
                slash_command: slashCommand,
            }).all();
            this.mergeHooksFromDbWithPRHooksByUniquePrefix(mainHooks, [], allHooks);
        } else {
            // an open PR's own hooks files are unreviewed: only the base branch's hooks run. A PR that fixes a broken
            // base hook therefore still runs the broken one and fails pr-status until merged; that trade-off is intended.
            const mainHooks = await gha_hooks(db).find({
                repo_full_name: repo_full_name,
                branch: baseBranch,
                hook: hookType,
            }).all();
            this.mergeHooksFromDbWithPRHooksByUniquePrefix(mainHooks, [], allHooks);
        }
        const triggeredHooks = matchHooksByFiles(allHooks, files_changed, this.log);
        return triggeredHooks;
    }

    private mergeHooksFromDbWithPRHooksByUniquePrefix(mainHooks: GhaHooks[], prHooks: GhaHook[], allHooks: Map<string, GhaHook[]>) {
        const groupedMainHooks = new Map<string, GhaHook[]>();
        for (const hook of mainHooks) {
            if (!groupedMainHooks.has(hook.pipeline_unique_prefix)) {
                groupedMainHooks.set(hook.pipeline_unique_prefix, [mapToHook(hook)]);
            } else {
                groupedMainHooks.get(hook.pipeline_unique_prefix)?.push(mapToHook(hook));
            }
        }
        const groupedPrHooks = new Map<string, GhaHook[]>();
        for (const hook of prHooks) {
            if (!groupedPrHooks.has(hook.pipeline_unique_prefix)) {
                groupedPrHooks.set(hook.pipeline_unique_prefix, [hook]);
            } else {
                groupedPrHooks.get(hook.pipeline_unique_prefix)?.push(hook);
            }
        }
        for (const [pipeline_unique_prefix, hooks] of groupedMainHooks) {
            allHooks.set(pipeline_unique_prefix, hooks);
        }
        for (const [pipeline_unique_prefix, hooks] of groupedPrHooks) {
            allHooks.set(pipeline_unique_prefix, hooks);
        }
    }

    async runWorkflow(octokit: InstanceType<typeof ProbotOctokit>,
                      pull_request: {
                          number: number;
                          head: { ref: string; sha: string };
                          base: {
                              ref: string;
                              repo: { default_branch: string; name: string; owner: { login: string } };
                              sha: string
                          };
                          merged?: boolean | null
                      },
                      action: string,
                      triggeredHooks: Set<GhaHook>, merge_commit_sha: string, prCheckId: number,
                      commandTokens?: string[] | undefined,
                      workflowFileExtension: string = ".yaml"
    ): Promise<TriggeredWorkflow[]> {
        let pr_action = action;
        if (pull_request.merged) {
            pr_action = "merged";
        } else if (action === "reopened") {
            pr_action = "opened";
        } else if (action === "synchronize") {
            pr_action = "opened";
        }
        const ctx: DispatchContext = {
            owner: pull_request.base.repo.owner.login,
            repo: pull_request.base.repo.name,
            defaultBranch: pull_request.base.repo.default_branch,
            triggerEvent: "pull_request",
            prNumber: pull_request.number,
            branch: pull_request.base.ref,
            headSha: pull_request.head.sha,
            mergeCommitSha: merge_commit_sha,
            variables: {
                'PR_HEAD_REF': pull_request.head.ref,
                'PR_HEAD_SHA': pull_request.head.sha,
                'PR_BASE_REF': pull_request.base.ref,
                'PR_BASE_SHA': pull_request.base.sha,
                'PR_MERGE_SHA': merge_commit_sha,
                'PR_NUMBER': pull_request.number,
                'PR_ACTION': pr_action,
            }
        };
        this.log.info(`Searching for workflow to run for PR #${pull_request.number} with action ${action}`);
        return this.runWorkflowForContext(octokit, ctx, triggeredHooks, prCheckId, commandTokens, workflowFileExtension);
    }

    async runWorkflowForContext(octokit: InstanceType<typeof ProbotOctokit>,
                                ctx: DispatchContext,
                                triggeredHooks: Set<GhaHook>,
                                prCheckId: number,
                                commandTokens?: string[] | undefined,
                                workflowFileExtension: string = ".yaml"
    ): Promise<TriggeredWorkflow[]> {
        const prNumber = ctx.prNumber;
        const headSha = ctx.headSha;
        const merge_commit_sha = ctx.mergeCommitSha;
        const hookConfig: HookConfig = ctx.hookConfig ?? "trusted";
        const triggerLabel = prNumber !== null ? `PR#${prNumber}` : `push ${headSha}`;
        const triggeredPipelines: TriggeredWorkflow[] = [];
        for (const hook of triggeredHooks) {
            const owner = ctx.owner;
            const repo = ctx.repo;
            const repoFullName = `${owner}/${repo}`;
            const isPushHook = hook.hook === "onPush";
            // only onPush hooks have a config source; every other hook is always recorded and claimed as trusted
            const runHookConfig: HookConfig = isPushHook ? hookConfig : "trusted";
            // a draft hook comes from the pushed branch: it must never run its workflow from another ref
            const pipeline_ref = runHookConfig === "draft"
                ? ctx.branch
                : (hook.pipeline_ref ? hook.pipeline_ref : ctx.defaultBranch);
            const workflow_id = `${hook.pipeline_name}${workflowFileExtension}`;
            const pipelineUniquePrefix = hook.pipeline_unique_prefix;
            const pipeline_name = `${pipelineUniquePrefix}-${headSha}`;
            let sharedParams = hook.shared_params;
            let pipelineParams = hook.pipeline_params;
            // only merge and push runs can race each other, so only they get the concurrency variables;
            // draft runs get their own group so they never cancel or queue behind trusted runs
            const common_serialized_variables: Record<string, string | number> = {
                ...ctx.variables,
                ...(hook.hook === "onBranchMerge" || isPushHook ? {
                    TRIGGER_EVENT: ctx.triggerEvent,
                    CONCURRENCY_KEY: `${pipelineUniquePrefix}-${ctx.branch}${runHookConfig === "draft" ? "-draft" : ""}`,
                } : {}),
                ...(isPushHook ? {HOOK_CONFIG: runHookConfig} : {}),
            };
            // merge all shared and pipeline params and common_serialized_variables. onPush params come from
            // config a branch may control (drafts), so for onPush runs the app-set variables always win.
            let serialized_variables = isPushHook ? {
                ...sharedParams,
                ...pipelineParams,
                ...common_serialized_variables
            } : {
                ...common_serialized_variables,
                ...sharedParams,
                ...pipelineParams
            }
            let inputs: Record<string, string> = {
                PIPELINE_NAME: pipeline_name,
                SERIALIZED_VARIABLES: JSON.stringify(serialized_variables)
            };
            const workflowInputsMap = new Map<string, { required: boolean, default?: string }>();
            // verify workflow exists and is active
            try {
                const resp = await octokit.rest.actions.getWorkflow({
                    owner: owner,
                    repo: repo,
                    workflow_id: workflow_id
                });
                if (resp.data.state !== "active") {
                    this.log.warn(`Workflow ${workflow_id} is not active in repo ${owner}/${repo}`);
                    await this.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, true, ctx.triggerEvent, runHookConfig);
                    triggeredPipelines.push({
                        name: pipeline_name,
                        inputs: inputs,
                        error: `Workflow ${workflow_id} is not active`
                    });
                    continue;
                }
                // download the workflow file to get the inputs
                try {
                    const workflowFileResp = await octokit.rest.repos.getContent({
                        owner: owner,
                        repo: repo,
                        path: resp.data.path,
                        ref: pipeline_ref
                    });
                    if ("content" in workflowFileResp.data) {
                        const workflowFileContent = Buffer.from(workflowFileResp.data.content, 'base64').toString();
                        const workflowYaml = load(workflowFileContent) as WorkflowDefinition;
                        const workflowInputs = workflowYaml.on.workflow_dispatch.inputs
                        for (const [key, value] of Object.entries(workflowInputs)) {
                            workflowInputsMap.set(key, value);
                        }
                        // check if PIPELINE_NAME and SERIALIZED_VARIABLES are required
                        if (!workflowInputsMap.has("PIPELINE_NAME") || !workflowInputsMap.has("SERIALIZED_VARIABLES")) {
                            this.log.warn(`Workflow ${workflow_id} does not have required inputs PIPELINE_NAME and SERIALIZED_VARIABLES`);
                            await this.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, true, ctx.triggerEvent, runHookConfig);
                            triggeredPipelines.push({
                                name: pipeline_name,
                                inputs: inputs,
                                error: `Workflow ${workflow_id} does not have required inputs PIPELINE_NAME and SERIALIZED_VARIABLES`
                            });
                            continue;
                        }
                        workflowInputsMap.delete("PIPELINE_NAME");
                        workflowInputsMap.delete("SERIALIZED_VARIABLES");
                        // add required inputs to inputs, if missing and no default value return error
                        let missingInputs = false;
                        for (const [key, value] of workflowInputsMap) {
                            if (value.required) {
                                if (serialized_variables[key] === undefined) {
                                    if (!value.default) {
                                        this.log.warn(`Workflow ${workflow_id} requires input ${key} which is missing in SERIALIZED_VARIABLES and has no default value`);
                                        await this.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, true, ctx.triggerEvent, runHookConfig);
                                        triggeredPipelines.push({
                                            name: pipeline_name,
                                            inputs: inputs,
                                            error: `Workflow ${workflow_id} requires input ${key} which is missing in SERIALIZED_VARIABLES and has no default value`
                                        });
                                        missingInputs = true;
                                    }
                                }
                            }
                        }
                        if (missingInputs) {
                            continue;
                        }
                    } else {
                        this.log.warn(`Failed to get workflow ${workflow_id} content in repo ${owner}/${repo}`);
                        await this.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, true, ctx.triggerEvent, runHookConfig);
                        triggeredPipelines.push({
                            name: pipeline_name,
                            inputs: inputs,
                            error: `Failed to get workflow ${workflow_id} content in repo ${owner}/${repo}`
                        });
                        continue;
                    }
                } catch (e) {
                    this.log.warn(e, `Failed to get workflow ${workflow_id} content in repo ${owner}/${repo}`);
                    await this.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, true, ctx.triggerEvent, runHookConfig);
                    triggeredPipelines.push({
                        name: pipeline_name,
                        inputs: inputs,
                        error: `Failed to get workflow ${workflow_id} content in repo ${owner}/${repo} with error ${e}`
                    });
                    continue;
                }
            } catch (e) {
                this.log.warn(e, `Failed to get workflow ${workflow_id} in repo ${owner}/${repo}`);
                await this.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, true, ctx.triggerEvent, runHookConfig);
                triggeredPipelines.push({
                    name: pipeline_name,
                    inputs: inputs,
                    error: `Failed to get workflow ${workflow_id}, probably does not exist in repo ${owner}/${repo}`
                });
                continue;
            }
            if (hook.hook === "onSlashCommand") {
                if (!commandTokens) {
                    this.log.error("Slash command hook type requires a slash command");
                    await this.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, true, ctx.triggerEvent, runHookConfig);
                    triggeredPipelines.push({
                        name: pipeline_name,
                        inputs: inputs,
                        error: `Slash command hook type requires a slash command`
                    });
                    continue;
                } else {
                    const command = commandTokens[0];
                    if (hook.slash_command !== command) {
                        this.log.info(`Slash command ${command} does not match hook slash command ${hook.slash_command}`);
                        await this.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, true, ctx.triggerEvent, runHookConfig);
                        triggeredPipelines.push({
                            name: pipeline_name,
                            inputs: inputs,
                            error: `Slash command ${command} does not match hook slash command ${hook.slash_command}`
                        });
                        continue;
                    }
                    const args = commandTokens.slice(1);
                    // substitute ${command} and ${args} if defined in shared and pipeline params that is json string
                    sharedParams = JSON.parse(JSON.stringify(sharedParams).replace("${command}", command).replace("${args}", args.join(" ")));
                    pipelineParams = JSON.parse(JSON.stringify(pipelineParams).replace("${command}", command).replace("${args}", args.join(" ")));
                    serialized_variables = {
                        ...common_serialized_variables,
                        ...sharedParams,
                        ...pipelineParams
                    }
                    inputs = {
                        PIPELINE_NAME: pipeline_name,
                        SERIALIZED_VARIABLES: JSON.stringify(serialized_variables)
                    }
                }
            }
            // add extra workflow inputs to inputs
            for (const [key, _] of workflowInputsMap) {
                if (serialized_variables[key] !== undefined) {
                    inputs[key] = serialized_variables[key]
                }
            }
            const workflowDispatch: workflowDispatchEventParameters = {
                owner: owner,
                repo: repo,
                workflow_id: workflow_id,
                ref: pipeline_ref,
                inputs: inputs,
                return_run_details: true
            };
            // Insert the record BEFORE dispatching: the workflow_job.queued webhook can be handled before the
            // dispatch call returns, and it must find this (still unbound) record rather than an older one
            // with the same pipeline_run_name.
            let workflowRun: { id: number };
            if (hook.hook === "onBranchMerge" || isPushHook) {
                // a direct push and the PR merge for the same commit (or a redelivered push) can both get here:
                // claim the run atomically
                let claimed: { id: number } | null;
                try {
                    claimed = await this.claimRun(this.buildRunRecord(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, false, ctx.triggerEvent, runHookConfig), ctx.branch);
                } catch (e) {
                    this.log.error(e, `Failed to record workflow run ${pipelineUniquePrefix} for ${triggerLabel}`);
                    triggeredPipelines.push({name: pipeline_name, inputs: inputs, error: `Failed to record workflow run: ${e}`});
                    continue;
                }
                if (!claimed) {
                    this.log.info(`Workflow ${pipelineUniquePrefix} (${runHookConfig}) already ran for merge commit ${merge_commit_sha}, skipping (${triggerLabel})`);
                    triggeredPipelines.push({name: pipeline_name, inputs: inputs, deduped: true});
                    continue;
                }
                workflowRun = claimed;
            } else {
                workflowRun = await this.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, hook.hook, repoFullName, false, ctx.triggerEvent, runHookConfig);
            }
            try {
                const resp = await octokit.rest.actions.createWorkflowDispatch(workflowDispatch);
                this.log.info(`Workflow ${pipelineUniquePrefix} triggered successfully for ${triggerLabel}`);
                await this.bindRunDetails(workflowRun.id, resp, pipelineUniquePrefix);
                triggeredPipelines.push({name: pipeline_name, inputs: inputs});
            } catch (e) {
                this.log.error(e, "Failed to trigger workflow " + pipelineUniquePrefix + " for " + triggerLabel);
                await gha_workflow_runs(db).update({id: workflowRun.id}, {status: "completed", conclusion: "failure"});
                triggeredPipelines.push({
                    name: pipeline_name,
                    inputs: inputs,
                    error: `Failed to trigger workflow ${workflow_id} for ref ${pipeline_ref}, with error ${e}`
                });
            }
        }
        return triggeredPipelines;
    }

    async createNewRun(workflowRunName: string,
                       headSha: string,
                       mergeCommitSha: string,
                       pipelineRunName: string,
                       workflowRunInputs: Record<string, string>,
                       prNumber: number | null,
                       prCheckId: number,
                       hookType: HookType,
                       repoFullName: string,
                       withError: boolean = false,
                       triggerEvent: TriggerEvent = "pull_request",
                       hookConfig: HookConfig = "trusted"
    ) {
        const workflowRun = this.buildRunRecord(workflowRunName, headSha, mergeCommitSha, pipelineRunName, workflowRunInputs, prNumber, prCheckId, hookType, repoFullName, withError, triggerEvent, hookConfig);
        const [inserted] = await gha_workflow_runs(db).insert(workflowRun);
        return inserted;
    }

    private buildRunRecord(workflowRunName: string,
                           headSha: string,
                           mergeCommitSha: string,
                           pipelineRunName: string,
                           workflowRunInputs: Record<string, string>,
                           prNumber: number | null,
                           prCheckId: number,
                           hookType: HookType,
                           repoFullName: string,
                           withError: boolean,
                           triggerEvent: TriggerEvent,
                           hookConfig: HookConfig = "trusted"
    ) {
        let workflowRun = {
            name: workflowRunName,
            head_sha: headSha,
            merge_commit_sha: mergeCommitSha,
            pipeline_run_name: pipelineRunName,
            workflow_run_inputs: workflowRunInputs,
            pr_number: prNumber,
            pr_check_id: prCheckId,
            hook: hookType,
            repo_full_name: repoFullName,
            hook_config: hookConfig,
            ...(triggerEvent === "push" ? {trigger_event: triggerEvent} : {}),
        }
        if (withError) {
            workflowRun = Object.assign(workflowRun, {
                status: "completed",
                conclusion: "failure"
            });
        }
        return workflowRun;
    }

    /**
     * Records an onBranchMerge or onPush run unless one already exists for the same repo, hook prefix, hook type,
     * hook config, merge commit sha and branch (the same commit fast-forwarded to another branch is a separate run,
     * and so are the trusted and draft runs of one hook).
     * A direct push and the merge of a PR for the same commit can both reach dispatch; the advisory lock makes the
     * check-then-insert atomic. The lock key ("dispatch:" + branch) is distinct from the hooks-cache key, so a git
     * clone holding the cache lock never blocks dispatch. Returns null when the run was already claimed. Throws on
     * lock/DB errors; callers must not dispatch without a recorded row.
     */
    async claimRun(run: ReturnType<Hooks["buildRunRecord"]>, branch: string): Promise<{ id: number } | null> {
        return withAdvisoryLock(run.repo_full_name, `dispatch:${branch}`, DISPATCH_LOCK_TIMEOUTS, async (tx) => {
            const candidates = await gha_workflow_runs(tx).find({
                repo_full_name: run.repo_full_name,
                name: run.name,
                merge_commit_sha: run.merge_commit_sha,
                hook: run.hook,
                hook_config: run.hook_config,
                branch: branch,
            }).orderByDesc("id").all();
            const existing = candidates.find(r => !isFailedUnboundRun(r));
            if (existing) {
                return null;
            }
            const [inserted] = await gha_workflow_runs(tx).insert({...run, branch});
            return inserted;
        });
    }

    /**
     * Binds the GitHub workflow run created by a dispatch to its record, when the API returned run details
     * (`return_run_details: true` -> 200). A 204 (e.g. GHES without this feature) leaves the record unbound;
     * the workflow_job.queued handler then binds it by pipeline_run_name.
     */
    private async bindRunDetails(recordId: number, resp: { status: number, data?: unknown }, pipelineUniquePrefix: string) {
        const details = resp.status === 200 ? resp.data as { workflow_run_id?: number, html_url?: string } | undefined : undefined;
        if (!details?.workflow_run_id) {
            this.log.debug(`Dispatch of ${pipelineUniquePrefix} returned no run details (status ${resp.status})`);
            return;
        }
        try {
            await gha_workflow_runs(db).update({id: recordId}, {
                workflow_run_id: details.workflow_run_id,
                ...(details.html_url ? {workflow_run_url: details.html_url} : {})
            });
        } catch (e) {
            // not fatal: the queued webhook still binds the record by name
            this.log.warn(e, `Failed to store run id ${details.workflow_run_id} for ${pipelineUniquePrefix}`);
        }
    }

    static mapEventTypeToHook(
        eventType: "closed" | "opened" | "reopened" | "synchronize" | "edited",
        merged: null | boolean): HookType {
        switch (eventType) {
            case "closed":
                if (merged) {
                    return "onBranchMerge";
                }
                return "onPullRequestClose";
            case "opened":
            case "reopened":
            case "synchronize":
            case "edited":
                return "onPullRequest";
        }
    }
}
