import type {components as webhooks} from "@octokit/openapi-webhooks-types";
import {Logger, ProbotOctokit} from "probot";
import type {RestEndpointMethodTypes} from "@octokit/plugin-rest-endpoint-methods";
import db, {gha_workflow_runs} from "./db/database.js";
import type {HookType} from "./__generated__/_enums.js";
import {GhaWorkflowRuns} from "./__generated__/index.js";
import {anyOf, not} from "@databases/pg-typed";
import type {HookConfig, TriggeredWorkflow} from "./hooks.js";
import type {TriggerEvent} from "./gha_loader.js";
import {githubId} from "./github_ids.js";

type CheckRunRerequestedEvent = webhooks["schemas"]["webhook-check-run-rerequested"];
type WorkflowJobCompletedEvent = webhooks["schemas"]["webhook-workflow-job-completed"];
type WorkflowJobInProgressEvent = webhooks["schemas"]["webhook-workflow-job-in-progress"];
type WorkflowJobQueuedEvent = webhooks["schemas"]["webhook-workflow-job-queued"];
type WorkflowJobEvent = WorkflowJobQueuedEvent | WorkflowJobInProgressEvent | WorkflowJobCompletedEvent;

export const GITHUB_CHECK_BYTESIZE_LIMIT = 65535;
const ansiPattern = [
    '[\\u001B\\u009B][[\\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]*)*)?\\u0007)',
    '(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))'
].join('|');
const ansiRegex = new RegExp(ansiPattern, 'g');

/** GitHub accepts at most this many annotations in one check run update */
const MAX_ANNOTATIONS_PER_UPDATE = 50;

/** GitHub answers 403 "This workflow is already running" when asked to re-run a run that hasn't finished. */
function isAlreadyRunning(error: unknown): boolean {
    const {status, message} = error as {status?: number; message?: string};
    return status === 403 && typeof message === "string" && message.includes("already running");
}

export enum PRCheckName {
    PRStatus = "pr-status",
    PRMerge = "pr-merge",
    PRClose = "pr-close",
    PRSlashCommand = "pr-slash-command",
    PushStatus = "push-status",
    PushStatusDraft = "push-status (draft)",
    PRHooksNotApplied = "pr-hooks-not-applied",
    PRHooksUntrustedBase = "pr-hooks-untrusted-base"
}

export enum PRCheckAction {
    ReRun = "re-run",
    ReRunFailed = "re-run-failed",
    SyncStatus = "sync-status"
}

export interface ReRunPayload {
    owner: string,
    repo: string,
    check_run_id: number,
    requested_action_identifier: PRCheckAction
}

export interface SyncStatusPayload {
    owner: string,
    repo: string,
    check_run_id: number
}

/** The GitHub workflow run (and job, when known) a per-run check is created for. */
interface RunCheckTarget {
    owner: string,
    repo: string,
    jobName: string,
    runId: number,
    jobId: number | null
}

export class GhaChecks {

    log: Logger;

    constructor(log: Logger) {
        this.log = log;
    }

    /**
     * Finds the workflow run record a workflow_job event belongs to.
     *
     * pipeline_run_name (`<hook>-<head sha>`) is NOT unique: triggering the same hook again for the same head
     * sha (e.g. a repeated slash command) inserts another record with the same name. So records are resolved,
     * newest first, by:
     *   1. the record already bound to this GitHub workflow run id (normally set right after dispatch from the
     *      `return_run_details` response, or by an earlier event of the same run),
     *   2. the newest record not yet bound to any run (dispatch returned 204, e.g. GHES, or the `queued` event
     *      arrived before the dispatch response was stored),
     *   3. the newest record with that name (previous behaviour, e.g. run id never recorded).
     * Legacy records created before the repo_full_name column was added have NULL repo_full_name and are
     * only considered when nothing matches the repo exactly.
     */
    private async findWorkflowRunWithFallback(pipelineRunName: string, repoFullName: string, workflowRunId?: number | null): Promise<GhaWorkflowRuns | null> {
        for (const repo_full_name of [repoFullName, null]) {
            const byName = {pipeline_run_name: pipelineRunName, repo_full_name};
            const candidates = workflowRunId
                ? [{...byName, workflow_run_id: workflowRunId}, {...byName, workflow_run_id: null}, byName]
                : [{...byName, workflow_run_id: null}, byName];
            for (const query of candidates) {
                const workflowRun = await gha_workflow_runs(db).find(query).orderByDesc("id").first();
                if (workflowRun) {
                    return workflowRun;
                }
            }
        }
        return null;
    }

    private checksUrl(owner: string, repo: string, prNumber: number | null, checkRunId?: number) {
        if (prNumber === null) {
            return checkRunId ? `https://github.com/${owner}/${repo}/runs/${checkRunId}` : `https://github.com/${owner}/${repo}/commits`;
        }
        const base = `https://github.com/${owner}/${repo}/pull/${prNumber}/checks`;
        return checkRunId ? `${base}?check_run_id=${checkRunId}` : base;
    }

    private targetLabel(prNumber: number | null, sha: string, prefix = "PR #") {
        return prNumber === null ? `push ${sha}` : `${prefix}${prNumber}`;
    }

    /**
     * The only place a check name is derived, from (hook, trigger_event, hook_config). A draft push run always maps
     * to `push-status (draft)`, so it can never create or update the required `push-status` check.
     */
    private hookToCheckName(hookType: HookType, triggerEvent: TriggerEvent = "pull_request", hookConfig: HookConfig = "trusted") {
        if (triggerEvent === "push" || hookType === "onPush") {
            return hookConfig === "draft" ? PRCheckName.PushStatusDraft : PRCheckName.PushStatus;
        }
        switch (hookType) {
            case "onPullRequest":
                return PRCheckName.PRStatus;
            case "onBranchMerge":
                return PRCheckName.PRMerge;
            case "onPullRequestClose":
                return PRCheckName.PRClose;
            case "onSlashCommand":
                return PRCheckName.PRSlashCommand;
        }
    }

    private runCheckName(run: GhaWorkflowRuns) {
        return this.hookToCheckName(run.hook, run.trigger_event as TriggerEvent, run.hook_config as HookConfig);
    }

    /** merge and push runs are reported on the merge commit / pushed sha, PR runs on the PR head */
    private checkSha(hookType: HookType, mergeCommitSha: string, headSha: string) {
        return hookType === "onBranchMerge" || hookType === "onPush" ? mergeCommitSha : headSha;
    }

    /**
     * An onPush check keeps its trigger reasons in output.text, set at creation. Updates that rebuild the output
     * re-send it, read from the check itself. Other checks have no text, so they skip the extra API call.
     */
    private async existingCheckText(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                                    checkRunId: number | null, hookType: HookType): Promise<{ text?: string }> {
        if (hookType !== "onPush" || !checkRunId) {
            return {};
        }
        try {
            const resp = await octokit.rest.checks.get({owner, repo, check_run_id: Number(checkRunId)});
            const text = resp.data.output?.text;
            return text ? {text} : {};
        } catch (error) {
            this.log.warn({err: error}, `Failed to read output text of check ${checkRunId}, updating it without the text`);
            return {};
        }
    }

    private detailsText(prCheck: { detailsText?: string }): { text?: string } {
        return prCheck.detailsText ? {text: prCheck.detailsText} : {};
    }

    async createPRCheck(octokit: InstanceType<typeof ProbotOctokit>, pull_request: {
        number: number | null;
        head: { sha: string };
        base: { repo: { name: string; owner: { login: string } } }
    }, hookType: HookType, merge_commit_sha: string, triggerEvent: TriggerEvent = "pull_request",
                        hookConfig: HookConfig = "trusted", detailsText?: string) {
        const checkName = this.hookToCheckName(hookType, triggerEvent, hookConfig);
        const sha = this.checkSha(hookType, merge_commit_sha, pull_request.head.sha);
        const label = this.targetLabel(pull_request.number, sha);
        this.log.info(`Creating ${checkName} check for ${pull_request.base.repo.owner.login}/${pull_request.base.repo.name} ${label}`);
        const params: RestEndpointMethodTypes["checks"]["create"]["parameters"] = {
            owner: pull_request.base.repo.owner.login,
            repo: pull_request.base.repo.name,
            name: checkName,
            head_sha: sha,
            status: "queued",
            started_at: new Date().toISOString(),
            output: {
                title: "Processing hooks",
                summary: `Processing hooks for ${hookType} to determine workflows to run`,
                ...(detailsText ? {text: detailsText} : {}),
            }
        }
        let checkRunUrl = this.checksUrl(pull_request.base.repo.owner.login, pull_request.base.repo.name, pull_request.number);
        let checkRunId = 0;
        try {
            const resp = await octokit.rest.checks.create(params);
            checkRunId = githubId(resp.data.id);
            checkRunUrl = this.checksUrl(pull_request.base.repo.owner.login, pull_request.base.repo.name, pull_request.number, checkRunId);
            this.log.info(`${checkName} check with id ${checkRunId} for ${label} created`);
        } catch (error) {
            this.log.error(error, `Failed to create ${checkName} check for ${label}`);
        }
        return {checkRunId, checkName, checkRunUrl, hookType, ...(detailsText ? {detailsText} : {})};
    }

    async createWorkflowRunCheckErrored(octokit: InstanceType<typeof ProbotOctokit>, pull_request: {
        number: number | null;
        head: { sha: string };
        base: { repo: { name: string; owner: { login: string } } }
    }, hookType: HookType, merge_commit_sha: string, erroredWorkflow: TriggeredWorkflow) {
        const {checkName} = this.parseHeadShaFromJobName(erroredWorkflow.name);
        this.log.info(`Creating ${checkName} check for ${pull_request.base.repo.owner.login}/${pull_request.base.repo.name}#${this.targetLabel(pull_request.number, pull_request.head.sha, "")}`);
        const sha = this.checkSha(hookType, merge_commit_sha, pull_request.head.sha);
        const summary = `<details><summary>❌: ${checkName}</summary><p>\n` +
            `\n` +
            `\n` +
            `### Error\n` +
            `\n` +
            `\`\`\`console\n` +
            `${erroredWorkflow.error}\n` +
            `\`\`\`\n` +
            `\n` +
            `\n` +
            `### Workflow run arguments\n` +
            `\n` +
            `\`\`\`json\n` +
            `\n` +
            `${JSON.stringify(erroredWorkflow.inputs, null, 2)} \n` +
            `\n` +
            `\`\`\`\n` +
            `\n` +
            `</p>\n` +
            `</details>`;
        const params: RestEndpointMethodTypes["checks"]["create"]["parameters"] = {
            owner: pull_request.base.repo.owner.login,
            repo: pull_request.base.repo.name,
            name: checkName,
            head_sha: sha,
            status: "completed",
            conclusion: "failure",
            completed_at: new Date().toISOString(),
            output: {
                title: "Workflow run errored",
                summary: summary
            }
        };
        try {
            const resp = await octokit.rest.checks.create(params);
            const check = resp.data;
            const checkId = githubId(check.id);
            const repoFullName = `${pull_request.base.repo.owner.login}/${pull_request.base.repo.name}`;
            await gha_workflow_runs(db).update({
                pipeline_run_name: erroredWorkflow.name,
                repo_full_name: repoFullName
            }, {
                status: check.status,
                check_run_id: checkId,
                workflow_run_url: this.checksUrl(pull_request.base.repo.owner.login, pull_request.base.repo.name, pull_request.number, checkId)
            });
        } catch (error) {
            this.log.error(error, `Failed to create ${checkName} check for ${this.targetLabel(pull_request.number, pull_request.head.sha)}`);
        }
    }

    /**
     * Informational check on the PR head listing the hooks files the PR changes. Those changes are not used
     * until the PR is merged: the PR's hooks always come from its base branch. Never throws.
     */
    async createPRHooksNotAppliedCheck(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                                       headSha: string, baseBranch: string, hookType: HookType, hookFiles: string[]) {
        const files = [...hookFiles].sort();
        try {
            await octokit.rest.checks.create({
                owner, repo,
                name: PRCheckName.PRHooksNotApplied,
                head_sha: headSha,
                status: "completed",
                conclusion: "neutral",
                output: {
                    title: "Hooks changes in this PR are not applied",
                    summary: `This PR changes ${files.length} hooks file(s). ${hookType} hooks for this PR run as defined `
                        + `on its base branch \`${baseBranch}\`; the changes apply once the PR is merged.\n\n`
                        + files.map(f => `- \`${f}\``).join("\n"),
                },
            });
        } catch (error) {
            this.log.error(error, `Failed to create ${PRCheckName.PRHooksNotApplied} check for ${owner}/${repo}@${headSha}`);
        }
    }

    /**
     * Informational check on the PR head: its base branch is not trusted to define hooks (not the default branch,
     * and no pull request review is required to change it), so none of its hooks run for this PR. Never throws.
     */
    async createPRHooksUntrustedBaseCheck(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                                          headSha: string, baseBranch: string, hookType: HookType, reason: string) {
        try {
            await octokit.rest.checks.create({
                owner, repo,
                name: PRCheckName.PRHooksUntrustedBase,
                head_sha: headSha,
                status: "completed",
                conclusion: "neutral",
                output: {
                    title: "Untrusted base branch: no hooks run",
                    summary: `No ${hookType} hooks run for this PR: its base branch \`${baseBranch}\` is untrusted `
                        + `because ${reason}. Hooks of a pull request run only when its base branch is the `
                        + `repository's default branch or requires pull request review (branch protection or a ruleset).`,
                },
            });
        } catch (error) {
            this.log.error(error, `Failed to create ${PRCheckName.PRHooksUntrustedBase} check for ${owner}/${repo}@${headSha}`);
        }
    }

    async updatePRCheckNoPipelinesTriggered(octokit: InstanceType<typeof ProbotOctokit>, pull_request: {
        number: number | null,
        head: { sha: string },
        base: {
            repo: {
                name: string,
                owner: { login: string }
            },
        },
    }, prCheck: {
        checkRunId: number;
        checkName: string,
        checkRunUrl: string,
        hookType: HookType,
        detailsText?: string
    }, summary?: string) {
        this.log.info(`Update ${prCheck.checkName} check for ${pull_request.base.repo.owner.login}/${pull_request.base.repo.name}#${this.targetLabel(pull_request.number, pull_request.head.sha, "")}`);
        const params: RestEndpointMethodTypes["checks"]["update"]["parameters"] = {
            owner: pull_request.base.repo.owner.login,
            repo: pull_request.base.repo.name,
            check_run_id: Number(prCheck.checkRunId),
            status: "completed",
            conclusion: "success",
            completed_at: new Date().toISOString(),
            output: {
                title: "No workflows to run",
                summary: summary ?? `No workflows to run for hook ${prCheck.hookType}`,
                ...this.detailsText(prCheck),
            }
        };
        try {
            const resp = await octokit.rest.checks.update(params);
            const checkRunId = githubId(resp.data.id);
            this.log.info(`${prCheck.checkName} check with id ${checkRunId} for ${this.targetLabel(pull_request.number, pull_request.head.sha)} created`);
        } catch (error) {
            this.log.error(error, `Failed to create ${prCheck.checkName} check for ${this.targetLabel(pull_request.number, pull_request.head.sha)}`);
        }
        return prCheck.checkRunUrl;
    }

    async updatePRCheckWithAnnotations(octokit: InstanceType<typeof ProbotOctokit>, pull_request: {
        number: number | null;
        head: { sha: string };
        base: { repo: { name: string; owner: { login: string } } }
    }, prCheck: { checkRunId: number; checkName: string, checkRunUrl: string, detailsText?: string }, annotationsForCheck: {
        annotation_level: "failure" | "notice" | "warning";
        message: string;
        path: string;
        start_line: number;
        end_line: number
    }[]) {
        this.log.info(`Update  ${prCheck.checkName} check for ${pull_request.base.repo.owner.login}/${pull_request.base.repo.name}#${this.targetLabel(pull_request.number, pull_request.head.sha, "")}`);
        // GitHub accepts at most 50 annotations per check update
        const shown = annotationsForCheck.slice(0, MAX_ANNOTATIONS_PER_UPDATE);
        const hidden = annotationsForCheck.length - shown.length;
        const summary = "Issues found in .gha.yml files" + (hidden > 0 ? `\n\n${hidden} more annotations not shown.` : "");
        const params: RestEndpointMethodTypes["checks"]["update"]["parameters"] = {
            owner: pull_request.base.repo.owner.login,
            repo: pull_request.base.repo.name,
            check_run_id: Number(prCheck.checkRunId),
            status: "completed",
            conclusion: "failure",
            completed_at: new Date().toISOString(),
            output: {
                title: "Issues found in .gha.yml files",
                summary,
                ...this.detailsText(prCheck),
                annotations: shown,
            }
        };
        try {
            const resp = await octokit.rest.checks.update(params);
            const checkRunId = githubId(resp.data.id);
            this.log.info(`${prCheck.checkName} check with id ${checkRunId} for ${this.targetLabel(pull_request.number, pull_request.head.sha)} created`);
        } catch (error) {
            this.log.error(error, `Failed to create ${prCheck.checkName} check for ${this.targetLabel(pull_request.number, pull_request.head.sha)}`);
        }
        return prCheck.checkRunUrl;
    }

    async updatePRCheckForAllErroredPipelines(octokit: InstanceType<typeof ProbotOctokit>, pull_request: {
        number: number | null;
        head: { sha: string };
        base: { repo: { name: string; owner: { login: string } } }
    }, prCheck: {
        checkRunId: number;
        checkName: string,
        checkRunUrl: string,
        hookType: HookType,
        detailsText?: string
    }, erroredWorkflows: TriggeredWorkflow[]) {
        this.log.info(`Update ${prCheck.checkName} check for ${pull_request.base.repo.owner.login}/${pull_request.base.repo.name}#${this.targetLabel(pull_request.number, pull_request.head.sha, "")}`);
        let summary = "❌Errored workflows:\n"
        for (const triggeredWorkflow of erroredWorkflows) {
            summary += `## ${triggeredWorkflow.name}\n` +
                '\n' +
                '\n' +
                `### Error\n` +
                `\n` +
                `\`\`\`console\n` +
                `${triggeredWorkflow.error}\n` +
                `\`\`\`\n` +
                `\n` +
                `\n` +
                `### Workflow run arguments\n` +
                `\n` +
                `\`\`\`json\n` +
                `\n` +
                `${JSON.stringify(triggeredWorkflow.inputs, null, 2)} \n` +
                `\n` +
                `\`\`\`\n` +
                `\n` +
                `\n`;

        }
        const params: RestEndpointMethodTypes["checks"]["update"]["parameters"] = {
            owner: pull_request.base.repo.owner.login,
            repo: pull_request.base.repo.name,
            check_run_id: Number(prCheck.checkRunId),
            status: "completed",
            conclusion: "failure",
            completed_at: new Date().toISOString(),
            output: {
                title: "All workflows errored. Nothing to do",
                summary: summary,
                ...this.detailsText(prCheck),
            }
        };
        try {
            const resp = await octokit.rest.checks.update(params);
            const checkRunId = githubId(resp.data.id);
            this.log.info(`${prCheck.checkName} check with id ${checkRunId} for ${this.targetLabel(pull_request.number, pull_request.head.sha)} created`);
            await gha_workflow_runs(db).update({
                ...(pull_request.number !== null ? {pr_number: pull_request.number} : {}),
                pr_check_id: checkRunId,
                hook: prCheck.hookType
            }, {
                pr_conclusion: "failure"
            });
        } catch (error) {
            this.log.error(error, `Failed to create ${prCheck.checkName} check for ${this.targetLabel(pull_request.number, pull_request.head.sha)}`);
        }
        return prCheck.checkRunUrl;
    }

    async updatePRCheckForTriggeredPipelines(octokit: InstanceType<typeof ProbotOctokit>, pull_request: {
        number: number | null,
        head: { sha: string },
        base: {
            repo: {
                name: string,
                owner: { login: string }
            },
        },
    }, prCheck: {
        checkRunId: number;
        checkName: string,
        checkRunUrl: string,
        hookType: HookType,
        detailsText?: string
    }) {
        this.log.info(`Update ${prCheck.checkName} check for ${pull_request.base.repo.owner.login}/${pull_request.base.repo.name}#${this.targetLabel(pull_request.number, pull_request.head.sha, "")}`);
        const workflowRuns = await gha_workflow_runs(db).find({
            ...(pull_request.number !== null ? {pr_number: pull_request.number} : {}),
            pr_check_id: prCheck.checkRunId,
            hook: prCheck.hookType
        }).all();
        const summary = await this.formatGHCheckSummaryAll(octokit, pull_request.base.repo.owner.login, pull_request.base.repo.name, workflowRuns);
        const params: RestEndpointMethodTypes["checks"]["update"]["parameters"] = {
            owner: pull_request.base.repo.owner.login,
            repo: pull_request.base.repo.name,
            check_run_id: Number(prCheck.checkRunId),
            status: "queued",
            output: {
                title: "Workflow runs are queued",
                summary: summary,
                ...this.detailsText(prCheck),
            },
            actions: this.getAvailableActions()
        };
        try {
            const resp = await octokit.rest.checks.update(params);
            const checkRunId = githubId(resp.data.id);
            this.log.info(`Updated ${prCheck.checkName} check with id ${checkRunId} for ${this.targetLabel(pull_request.number, pull_request.head.sha)} in progress`);
        } catch (error) {
            this.log.error(error, `Failed to create ${prCheck.checkName} check for ${this.targetLabel(pull_request.number, pull_request.head.sha)}`);
        }
        return prCheck.checkRunUrl;
    }

    private parseHeadShaFromJobName(jobName: string): { headSha: string | undefined, checkName: string } {
        // parse head sha from job name %s-%s-%s last part is sha
        const headSha = jobName.split("-").pop();
        // get check name from job name %s-%s-%s all parts except last one
        const checkName = jobName.split("-").slice(0, -1).join("-");
        return {headSha, checkName};
    }

    async updateWorkflowRunCheckQueued(octokit: InstanceType<typeof ProbotOctokit>, payload: WorkflowJobQueuedEvent) {
        const workflowJob = payload.workflow_job;
        const workflowRun = await this.findWorkflowRunWithFallback(workflowJob.name, payload.repository.full_name, workflowJob.run_id);
        if (!workflowRun) {
            this.log.warn(`Workflow run ${workflowJob.name} is not exist in db`);
            return;
        }
        await this.createWorkflowRunCheck(octokit, this.runCheckTarget(payload), workflowRun);
    }

    private runCheckTarget(payload: WorkflowJobEvent): RunCheckTarget {
        return {
            owner: payload.repository.owner.login,
            repo: payload.repository.name,
            jobName: payload.workflow_job.name,
            runId: payload.workflow_job.run_id,
            jobId: payload.workflow_job.id
        };
    }

    /**
     * Creates the per-run check of a dispatched workflow run (status queued) and binds the run's row to it, the
     * workflow run and the job. Returns the row as updated, or null when the check could not be created.
     */
    private async createWorkflowRunCheck(octokit: InstanceType<typeof ProbotOctokit>, run: RunCheckTarget,
                                         workflowRun: GhaWorkflowRuns): Promise<GhaWorkflowRuns | null> {
        const {headSha, checkName} = this.parseHeadShaFromJobName(run.jobName);
        if (!headSha) {
            this.log.error("Failed to parse head sha from pipeline name " + run.jobName);
            return null;
        }
        const sha = this.checkSha(workflowRun.hook, workflowRun.merge_commit_sha, headSha);
        const summary = this.formatGHCheckSummary(workflowRun, "", "queued", null);
        const params: RestEndpointMethodTypes["checks"]["create"]["parameters"] = {
            owner: run.owner,
            repo: run.repo,
            name: checkName,
            head_sha: sha,
            details_url: `https://github.com/${run.owner}/${run.repo}/actions/runs/${run.runId}`,
            status: "queued",
            started_at: new Date().toISOString(),
            output: {
                title: "Workflow runs are queued",
                summary: summary
            }
        };
        try {
            const resp = await octokit.rest.checks.create(params);
            const check = resp.data;
            const binding = {
                workflow_run_id: run.runId,
                workflow_job_id: run.jobId ?? workflowRun.workflow_job_id,
                status: check.status,
                check_run_id: githubId(check.id),
                workflow_run_url: check.details_url
            };
            // by primary key: other records may share this pipeline_run_name (see findWorkflowRunWithFallback)
            await gha_workflow_runs(db).update({id: workflowRun.id}, binding);
            return {...workflowRun, ...binding};
        } catch (error) {
            this.log.error(error, `Failed to create ${checkName} check for workflow run ${run.jobName} as queued`);
            return null;
        }
    }

    /**
     * The run's row with its per-run check, creating the check first when the queued event never did (its delivery
     * was lost or failed). Without it the run would never count as finished and its aggregate check would stay in
     * progress. Only the completed event does this: in_progress can arrive together with queued (a runner that picks
     * the job up at once), and both would create a check. A row bound to another workflow run is left alone.
     */
    private async withWorkflowRunCheck(octokit: InstanceType<typeof ProbotOctokit>, payload: WorkflowJobCompletedEvent,
                                       workflowRun: GhaWorkflowRuns): Promise<GhaWorkflowRuns | null> {
        if (workflowRun.check_run_id) {
            return workflowRun;
        }
        const runId = payload.workflow_job.run_id;
        if (workflowRun.workflow_run_id !== null && Number(workflowRun.workflow_run_id) !== runId) {
            this.log.warn(`Workflow run ${workflowRun.pipeline_run_name} (id ${workflowRun.id}) is bound to run ${workflowRun.workflow_run_id}, not ${runId}; not creating its check`);
            return null;
        }
        this.log.warn(`Workflow run ${workflowRun.pipeline_run_name} has no check yet (queued event missed); creating it on completed`);
        return await this.createWorkflowRunCheck(octokit, this.runCheckTarget(payload), workflowRun);
    }

    /**
     * Updates a GitHub check for a workflow run with current status and logs
     * @param octokit GitHub API client
     * @param owner Repository owner
     * @param repo Repository name
     * @param workflowRun The workflow run data
     * @param status Current workflow status
     * @param conclusion Current workflow conclusion
     * @returns Promise resolving when the check is updated
     */
    async updateWorkflowRunCheck(
        octokit: InstanceType<typeof ProbotOctokit>,
        owner: string,
        repo: string,
        workflowRun: GhaWorkflowRuns,
        status: string | null,
        conclusion: string | null
    ) {
        if (!workflowRun.check_run_id) {
            this.log.warn(`Check run id is not exist for workflow run ${workflowRun.pipeline_run_name}`);
            return;
        }
        if (status === null || status !== "completed" && status !== "in_progress" && status !== "queued") {
            this.log.warn(`${status} is not valid for workflow run ${workflowRun.pipeline_run_name}`);
            return;
        }

        let summary: string;

        if (status === "completed") {
            const textEncoder = new TextEncoder();
            const summaryWithoutLogs = this.formatGHCheckSummary(workflowRun, conclusion || "", status, "-");
            const summaryWithoutLogsByteSize = textEncoder.encode(summaryWithoutLogs).length;

            if (summaryWithoutLogsByteSize >= GITHUB_CHECK_BYTESIZE_LIMIT) {
                summary = `${this.getWorkflowStatusIcon(conclusion || "", status)}: **[${workflowRun.pipeline_run_name}](${workflowRun.workflow_run_url})**`;
            } else {
                const logMaxBytesize = GITHUB_CHECK_BYTESIZE_LIMIT - summaryWithoutLogsByteSize;
                const workflowJobLog = workflowRun.workflow_job_id ? await this.getWorkflowJobLog(octokit, owner, repo, workflowRun.workflow_job_id, logMaxBytesize) : null;
                summary = this.formatGHCheckSummary(workflowRun, conclusion || "", status, workflowJobLog);
            }
        } else {
            summary = this.formatGHCheckSummary(workflowRun, "", status, null);
        }

        const checkParams: RestEndpointMethodTypes["checks"]["update"]["parameters"] = {
            owner: owner,
            repo: repo,
            check_run_id: Number(workflowRun.check_run_id),
            status: status,
            output: {
                title: status === "completed" ? "Workflow run completed" :
                    status === "in_progress" ? "Workflow run in progress" :
                        "Workflow run queued",
                summary: summary
            }
        };

        if (status === "completed" && conclusion) {
            if (!["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required"].includes(conclusion)) {
                this.log.warn(`${conclusion} is not valid for workflow run ${workflowRun.pipeline_run_name}`);
                return;
            }
            checkParams.conclusion = conclusion as "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required";
            checkParams.completed_at = new Date().toISOString();
        }

        try {
            const resp = await octokit.rest.checks.update(checkParams);

            // Update workflow run in db
            await gha_workflow_runs(db).update({
                pipeline_run_name: workflowRun.pipeline_run_name,
                repo_full_name: workflowRun.repo_full_name,
                check_run_id: workflowRun.check_run_id
            }, {
                status: status,
                conclusion: conclusion,
            });

            this.log.info(`Updated check run with id ${workflowRun.check_run_id} for workflow run ${workflowRun.pipeline_run_name}`);
            return resp.data;
        } catch (error) {
            this.log.error(error, `Failed to update check run with id ${workflowRun.check_run_id} for workflow run ${workflowRun.pipeline_run_name}`);
            return;
        }
    }

    async updateWorkflowRunCheckInProgress(octokit: InstanceType<typeof ProbotOctokit>, payload: WorkflowJobInProgressEvent) {
        const workflowJob = payload.workflow_job;
        const repoFullName = payload.repository.full_name;
        const workflowRun = await this.findWorkflowRunWithFallback(workflowJob.name, repoFullName, workflowJob.run_id);

        if (!workflowRun) {
            this.log.warn(`Workflow run ${workflowJob.name} is not exist in db`);
            return;
        }
        // only updates an existing check; if the queued event was missed, the check is created on completed
        // (see withWorkflowRunCheck), never here, so a queued/in_progress race can't create it twice
        await this.updateWorkflowRunCheck(octokit, payload.repository.owner.login, payload.repository.name, workflowRun, "in_progress", null);
    }

    async updateWorkflowRunCheckCompleted(octokit: InstanceType<typeof ProbotOctokit>, payload: WorkflowJobCompletedEvent) {
        const workflowJob = payload.workflow_job;
        const repoFullName = payload.repository.full_name;
        const workflowRun = await this.findWorkflowRunWithFallback(workflowJob.name, repoFullName, workflowJob.run_id);

        if (!workflowRun) {
            this.log.warn(`Workflow run ${workflowJob.name} is not exist in db`);
            return;
        }
        const withCheck = await this.withWorkflowRunCheck(octokit, payload, workflowRun);
        if (withCheck) {
            await this.updateWorkflowRunCheck(octokit, payload.repository.owner.login, payload.repository.name, withCheck,
                "completed", payload.workflow_job.conclusion);
        }
    }

    async updatePRStatusCheckInProgress(octokit: InstanceType<typeof ProbotOctokit>, payload: WorkflowJobInProgressEvent) {
        const workflowJob = payload.workflow_job;
        const repoFullName = payload.repository.full_name;
        const workflowRun = await this.findWorkflowRunWithFallback(workflowJob.name, repoFullName, workflowJob.run_id);
        // update pr_status check run
        if (!workflowRun) {
            this.log.warn(`Workflow run ${workflowJob.name} is not exist in db`);
        } else {
            const allPRWorkflowRuns = await gha_workflow_runs(db).find({
                pr_check_id: workflowRun.pr_check_id,
                hook: workflowRun.hook,
            }).all();
            const summary = await this.formatGHCheckSummaryAll(octokit, payload.repository.owner.login, payload.repository.name, allPRWorkflowRuns, "in_progress");
            const text = await this.existingCheckText(octokit, payload.repository.owner.login, payload.repository.name, workflowRun.pr_check_id, workflowRun.hook);
            const params: RestEndpointMethodTypes["checks"]["update"]["parameters"] = {
                owner: payload.repository.owner.login,
                repo: payload.repository.name,
                check_run_id: Number(workflowRun.pr_check_id),
                status: "in_progress",
                output: {
                    title: "Workflow runs in progress",
                    summary: summary,
                    ...text,
                },
                actions: this.getAvailableActions()
            };
            const checkName = this.runCheckName(workflowRun);
            try {
                await octokit.rest.checks.update(params);
                this.log.info(`Updating ${checkName} check with id ${workflowRun.pr_check_id} for ${this.targetLabel(workflowRun.pr_number, workflowRun.head_sha)} in progress`);
            } catch (error) {
                this.log.error(error, `Failed to update ${checkName} check with id ${workflowRun.pr_check_id} for ${this.targetLabel(workflowRun.pr_number, workflowRun.head_sha)} in progress`);
            }
        }
    }

    private stripAnsi(text: string) {
        return text.replace(ansiRegex, '');
    }

    private truncateStringToByteLength(str: string, maxLengthBytes: number): string {
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const bytes = encoder.encode(str);
        if (bytes.length <= maxLengthBytes) {
            return str; // No need to truncate
        }
        const truncatedBytes = bytes.slice(bytes.length - maxLengthBytes);
        return decoder.decode(truncatedBytes).replace(/\uFFFD/g, "");
    }

    private async getWorkflowJobLog(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string, jobId: number, logMaxBytesize: number) {
        let workflowJobLog = null;
        try {
            const workflowJobLogResp = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
                owner: owner,
                repo: repo,
                job_id: Number(jobId)
            });
            const data = String(workflowJobLogResp.data);
            workflowJobLog = this.truncateStringToByteLength(data, logMaxBytesize);
        } catch (error) {
            // right after a job completes GitHub can redirect to a log blob that isn't uploaded yet (404 BlobNotFound);
            // the summary is re-rendered on later events of the same check, which fetch the log again
            if ((error as {status?: number}).status === 404) {
                this.log.info(`Log for workflow job ${jobId} is not available yet`);
            } else {
                this.log.warn({err: error}, `Failed to get workflow job log for ${jobId}`);
            }
        }
        if (workflowJobLog === null) {
            return null;
        }
        return this.stripAnsi(workflowJobLog);
    }

    private formatGHCheckSummary(workflow: GhaWorkflowRuns, conclusion: string, status: string, log: string | null) {
        const workflowRunStatusIcon = this.getWorkflowStatusIcon(conclusion, status);
        let summary = `<details><summary>${workflowRunStatusIcon}: ${workflow.name}</summary><p>\n` +
            `\n` +
            `\n` +
            `**[View Workflow Run](${workflow.workflow_run_url})**` +
            `\n` +
            `\n`;
        if (log) {
            summary += `### Workflow logs tail\n` +
                `    \n` +
                `\`\`\`console\n` +
                `${log}\`\`\`\n`;
        }
        summary += `### Workflow run arguments\n` +
            `\n` +
            `\`\`\`json\n` +
            `\n` +
            `${JSON.stringify(workflow.workflow_run_inputs, null, 2)} \n` +
            `\n` +
            `\`\`\`\n` +
            `\n` +
            `</p>\n` +
            `</details>`;
        return summary;
    }

    private getWorkflowStatusIcon(conclusion: string, status: string) {
        if (conclusion === "failure") {
            return "❌";
        } else if (conclusion === "success") {
            return "✅";
        } else if (status === "in_progress") {
            return "\uD83D\uDD04";
        } else {
            return "⏸️";
        }
    }

    async formatGHCheckSummaryAll(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string, workflowRuns: GhaWorkflowRuns[], status: string = "") {
        let summaryWithoutLogs = ""
        for (const workflowRun of workflowRuns) {
            const workflowRunConclusion = workflowRun.conclusion ? workflowRun.conclusion : "";
            const workflowRunStatus = workflowRun.status ? workflowRun.status : status;
            summaryWithoutLogs += this.formatGHCheckSummary(workflowRun, workflowRunConclusion, workflowRunStatus, "-");
            summaryWithoutLogs += "\n";
        }
        const textEncoder = new TextEncoder();
        const summaryWithoutLogsByteSize = textEncoder.encode(summaryWithoutLogs).length;
        if (summaryWithoutLogsByteSize >= GITHUB_CHECK_BYTESIZE_LIMIT) {
            // create simplified summary
            let summary = "";
            for (const workflowRun of workflowRuns) {
                const workflowRunConclusion = workflowRun.conclusion ? workflowRun.conclusion : "";
                const workflowRunStatus = workflowRun.status ? workflowRun.status : status;
                const workflowRunStatusIcon = this.getWorkflowStatusIcon(workflowRunConclusion, workflowRunStatus);
                summary += `${workflowRunStatusIcon}: **[${workflowRun.name}](${workflowRun.workflow_run_url})**\n`;
            }
            const summaryByteSize = textEncoder.encode(summary).length;
            if (summaryByteSize >= GITHUB_CHECK_BYTESIZE_LIMIT) {
                return this.truncateStringToByteLength(summary, GITHUB_CHECK_BYTESIZE_LIMIT);
            }
            return summary;
        }
        let summary = "";
        let logMaxBytesize = GITHUB_CHECK_BYTESIZE_LIMIT - summaryWithoutLogsByteSize;
        if (workflowRuns.length > 0) {
            logMaxBytesize = Math.floor(logMaxBytesize / workflowRuns.length);
        }
        for (const workflowRun of workflowRuns) {
            const workflowRunConclusion = workflowRun.conclusion ? workflowRun.conclusion : "";
            const workflowRunStatus = workflowRun.status ? workflowRun.status : status;
            let workflowJobLog: string | null = null;
            if (workflowRun.workflow_job_id !== null && logMaxBytesize > 0) {
                workflowJobLog = await this.getWorkflowJobLog(octokit, owner, repo, workflowRun.workflow_job_id, logMaxBytesize);
            }
            summary += this.formatGHCheckSummary(workflowRun, workflowRunConclusion, workflowRunStatus, workflowJobLog);
            summary += "\n";
        }
        return summary;
    }

    async updatePRStatusCheckCompleted(octokit: InstanceType<typeof ProbotOctokit>, payload: WorkflowJobCompletedEvent) {
        const workflowJob = payload.workflow_job;
        const repoFullName = payload.repository.full_name;
        const workflowRun = await this.findWorkflowRunWithFallback(workflowJob.name, repoFullName, workflowJob.run_id);
        if (!workflowRun) {
            this.log.warn(`Workflow run ${workflowJob.name} is not exist in db`);
            return;
        }
        const prNumber = workflowRun.pr_number;
        const prCheckId = workflowRun.pr_check_id;
        const prLabel = prNumber === null ? `push ${workflowRun.head_sha}` : `pr #${prNumber}`;
        if (prCheckId === null) {
            this.log.warn(`Workflow run ${workflowJob.name} does not have pr_check_id`);
            return;
        }
        const allPRWorkflowRuns = await gha_workflow_runs(db).find({
            pr_check_id: prCheckId,
        }).all();
        if (allPRWorkflowRuns.length === 0) {
            this.log.warn(`No workflow runs for ${payload.repository.full_name} ${prLabel} found with pr_check_id ${prCheckId} and pr_status_conclusion is null in db`);
        } else {
            const finished = allPRWorkflowRuns.every((run) => run.status === "completed");
            if (finished) {
                this.log.info("All jobs finished for " + prLabel);
                const conclusion = this.getConclusion(allPRWorkflowRuns);
                const actions = this.getAvailableActions(conclusion);
                const owner = payload.repository.owner.login;
                const repo = payload.repository.name;
                const summary = await this.formatGHCheckSummaryAll(octokit, owner, repo, allPRWorkflowRuns, "completed");
                const prCheckId = allPRWorkflowRuns[0].pr_check_id;
                if (!prCheckId) {
                    this.log.warn(`Check run id is not exist for workflow run ${workflowJob.name}`);
                    return;
                }
                const text = await this.existingCheckText(octokit, owner, repo, prCheckId, allPRWorkflowRuns[0].hook);
                const params: RestEndpointMethodTypes["checks"]["update"]["parameters"] = {
                    owner: owner,
                    repo: repo,
                    check_run_id: Number(prCheckId),
                    status: "completed",
                    conclusion: conclusion,
                    completed_at: new Date().toISOString(),
                    output: {
                        title: "All workflow runs completed",
                        summary: summary,
                        ...text,
                    },
                    actions: actions
                };
                const checkName = this.runCheckName(allPRWorkflowRuns[0]);
                try {
                    await octokit.rest.checks.update(params);
                    this.log.info(`Updating ${checkName} check with id ${prCheckId} for ${prLabel} completed`);
                    await gha_workflow_runs(db).update({pr_check_id: prCheckId}, {
                        pr_conclusion: conclusion,
                    });
                    await this.createPRCommentWithCheckUrlAfterMergeIfFailed(octokit, owner, repo, prNumber, allPRWorkflowRuns[0], conclusion, summary);
                } catch (error) {
                    this.log.error(error, `Failed to update ${checkName} check with id ${prCheckId} for ${prLabel} as completed`);
                }
            } else {
                this.log.info("Some jobs not finished for " + prLabel);
            }
        }
    }

    private async createPRCommentWithCheckUrlAfterMergeIfFailed(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string, prNumber: number | null, prWorkflowRuns: GhaWorkflowRuns, conclusion: string, summary: string) {
        if (conclusion === "success") {
            return;
        }
        if (prWorkflowRuns.trigger_event === "push" || prNumber == null) {
            return;
        }
        if (prWorkflowRuns.hook !== "onBranchMerge") {
            return;
        }
        const checkName = this.runCheckName(prWorkflowRuns);
        const checkRunUrl = `https://github.com/${owner}/${repo}/runs/${prWorkflowRuns.pr_check_id}`
        const prComment = `# ${checkName} completed with ${conclusion}\n` +
            `**[Check run](${checkRunUrl})**\n` +
            `${summary}`;
        try {
            await octokit.rest.issues.createComment({
                owner: owner,
                repo: repo,
                issue_number: prNumber,
                body: prComment
            });
        } catch (error) {
            this.log.error(error, `Failed to create comment for PR #${prNumber}`);
        }
    }

    private getAvailableActions(conclusion: string = "") {
        const syncStatusAction = {
            label: "Sync status",
            description: "Sync current workflow status",
            identifier: PRCheckAction.SyncStatus
        };
        // if no conclusion, then only sync status is available
        if (conclusion === "") {
            return [syncStatusAction];
        } else {
            const reRunAction = {
                label: "Re-run",
                description: "Re-run all workflows",
                identifier: PRCheckAction.ReRun
            };
            const actions = [
                reRunAction,
                syncStatusAction
            ];
            if (conclusion !== "success") {
                actions.push({
                    label: "Re-run failed",
                    description: "Re-run failed workflows",
                    identifier: PRCheckAction.ReRunFailed
                });
            }
            return actions;
        }
    }

    private getConclusion(workflowRuns: GhaWorkflowRuns[]) {
        // get conclusion from workflow runs
        // conclusion values | "success" | "failure" | "cancelled"  | "skipped" | "action_required" | "neutral" | "stale" | "timed_out";
        // if all the jobs are success, then the conclusion is success
        if (workflowRuns.every((r) => r.conclusion === "success")) {
            return "success";
        } else if (workflowRuns.some((r) => r.conclusion === "failure")) {
            // if any of the jobs failed, then the conclusion is failure
            return "failure";
        } else if (workflowRuns.some((r) => r.conclusion === "cancelled")) {
            return "cancelled";
        } else if (workflowRuns.some((r) => r.conclusion === "skipped")) {
            return "skipped";
        } else if (workflowRuns.some((r) => r.conclusion === "action_required")) {
            return "action_required";
        } else if (workflowRuns.some((r) => r.conclusion === "neutral")) {
            return "neutral";
        } else if (workflowRuns.some((r) => r.conclusion === "stale")) {
            return "stale";
        } else if (workflowRuns.some((r) => r.conclusion === "timed_out")) {
            return "timed_out";
        } else {
            return "failure";
        }
    }

    private getStatus(workflowRuns: GhaWorkflowRuns[]) {
        // get status from workflow runs
        // status values | "queued" | "in_progress" | "completed";
        if (workflowRuns.every((r) => r.status === "completed")) {
            return "completed";
        } else if (workflowRuns.some((r) => r.status === "in_progress")) {
            return "in_progress";
        } else {
            return "queued";
        }
    }

    async triggerReRunPRCheck(octokit: InstanceType<typeof ProbotOctokit>, payload: ReRunPayload) {
        let prRelatedWorkflowRuns: GhaWorkflowRuns[] = []
        const actionIdentifier = payload.requested_action_identifier;
        const checkId = payload.check_run_id;
        if (actionIdentifier === PRCheckAction.ReRun) {
            this.log.info(`Find all workflow runs that match check id ${checkId}`);
            prRelatedWorkflowRuns = await gha_workflow_runs(db).find({
                pr_check_id: checkId,
                pr_conclusion: not(null),
            }).all();
        } else if (actionIdentifier === PRCheckAction.ReRunFailed) {
            this.log.info(`Find all workflow runs that match check id ${checkId} and conclusion is not success`);
            prRelatedWorkflowRuns = await gha_workflow_runs(db).find({
                pr_check_id: checkId,
                pr_conclusion: not(null),
                conclusion: anyOf(["failure", "cancelled", "skipped", "action_required", "neutral", "stale", "timed_out"])
            }).all();
        }
        // find all workflow runs for this with same pr_check_id
        if (prRelatedWorkflowRuns.length === 0) {
            this.log.warn(`No workflow runs for check id ${checkId} found in db`);
        } else {
            const nothingToReRun = prRelatedWorkflowRuns.every((run) => run.workflow_run_id === null);
            if (nothingToReRun) {
                this.log.warn(`All workflow runs for check id ${checkId} does not have workflow_run_id, nothing to re-run`);
                return;
            }
            await this.cleanupPreviousResultFor(prRelatedWorkflowRuns);
            await this.reCreatePrCheck(prRelatedWorkflowRuns[0], octokit, checkId, payload.owner, payload.repo);
            await this.triggerReRunFor(prRelatedWorkflowRuns, octokit, payload.owner, payload.repo);
        }
    }

    private async reCreatePrCheck(prRelatedWorkflowRun: GhaWorkflowRuns, octokit: InstanceType<typeof ProbotOctokit>, pr_check_id: number, owner: string, repo: string) {
        const checkName = this.runCheckName(prRelatedWorkflowRun);
        this.log.info(`Re-creating ${checkName} check for ${owner}/${repo}#${prRelatedWorkflowRun.pr_number ?? prRelatedWorkflowRun.head_sha}`);
        const sha = this.checkSha(prRelatedWorkflowRun.hook, prRelatedWorkflowRun.merge_commit_sha, prRelatedWorkflowRun.head_sha);
        // the new check replaces the old one, so it carries over the old check's trigger reasons
        const text = await this.existingCheckText(octokit, owner, repo, pr_check_id, prRelatedWorkflowRun.hook);
        const params: RestEndpointMethodTypes["checks"]["create"]["parameters"] = {
            owner: owner,
            repo: repo,
            name: checkName,
            head_sha: sha,
            status: "queued",
            started_at: new Date().toISOString(),
            output: {
                title: "Workflows re-run in progress",
                summary: "All workflows that belong to this check are re-run",
                ...text,
            },
            actions: this.getAvailableActions(),
        };
        try {
            const resp = await octokit.rest.checks.create(params);
            const newPRcheckRunId = githubId(resp.data.id);
            this.log.info(`${checkName} check with id ${newPRcheckRunId} for ${this.targetLabel(prRelatedWorkflowRun.pr_number, prRelatedWorkflowRun.head_sha)} created`);
            await gha_workflow_runs(db).update({pr_check_id: pr_check_id}, {
                pr_check_id: newPRcheckRunId,
                pr_conclusion: null
            });
        } catch (error) {
            this.log.error(error, `Failed to create ${checkName} check for ${this.targetLabel(prRelatedWorkflowRun.pr_number, prRelatedWorkflowRun.head_sha)}`);
        }
    }

    private async triggerReRunFor(workflowRuns: GhaWorkflowRuns[], octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string) {
        for (const workflowRun of workflowRuns) {
            if (workflowRun.workflow_run_id === null) {
                this.log.warn(`Workflow run ${workflowRun.pipeline_run_name} does not have workflow_run_id`);
                continue;
            }
            try {
                const params: RestEndpointMethodTypes["actions"]["reRunWorkflow"]["parameters"] = {
                    owner: owner,
                    repo: repo,
                    run_id: Number(workflowRun.workflow_run_id)
                };
                await octokit.rest.actions.reRunWorkflow(params);
                this.log.info(`Re-run workflow ${workflowRun.pipeline_run_name} with id ${workflowRun.workflow_run_id} for ${this.targetLabel(workflowRun.pr_number, workflowRun.head_sha)} created`);
            } catch (error) {
                const label = `${workflowRun.pipeline_run_name} with id ${workflowRun.workflow_run_id} for ${this.targetLabel(workflowRun.pr_number, workflowRun.head_sha)}`;
                if (isAlreadyRunning(error)) {
                    // the run is still going, so its job events update the re-created check just as a re-run's would
                    this.log.warn(`Workflow run ${label} is already running; its result will update the check`);
                } else {
                    this.log.error(error, `Failed to re-run workflow ${label}`);
                }
            }
        }
    }

    private getTitleFrom(status: string) {
        if (status === "completed") {
            return "All workflow runs completed";
        } else if (status === "in_progress") {
            return "Workflow runs in progress";
        } else {
            return "Workflow runs are queued";
        }
    }

    /**
     * The row with its per-run check for a status sync. A finished run whose queued event was missed never got a
     * check, so its status would never be refreshed and the aggregate check could not complete; create the check
     * for it here. Like the completed event (see withWorkflowRunCheck), only a finished run gets one.
     */
    private async withSyncedRunCheck(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                                     workflowRun: GhaWorkflowRuns, currentStatus: string | null): Promise<GhaWorkflowRuns> {
        if (workflowRun.check_run_id || currentStatus !== "completed") {
            return workflowRun;
        }
        const runId = Number(workflowRun.workflow_run_id);
        let jobId: number | null = null;
        if (!workflowRun.workflow_job_id) {
            try {
                const jobs = await octokit.rest.actions.listJobsForWorkflowRun({owner, repo, run_id: runId});
                jobId = jobs.data.jobs[0]?.id ?? null;
            } catch (error) {
                this.log.warn({err: error}, `Failed to list jobs of workflow run ${runId}`);
            }
        }
        this.log.warn(`Workflow run ${workflowRun.pipeline_run_name} has no check (queued event missed); creating it on sync`);
        const created = await this.createWorkflowRunCheck(octokit,
            {owner, repo, jobName: workflowRun.pipeline_run_name, runId, jobId}, workflowRun);
        return created ?? workflowRun;
    }

    async syncPRCheckStatus(octokit: InstanceType<typeof ProbotOctokit>, payload: SyncStatusPayload) {
        const checkId = payload.check_run_id;
        const owner = payload.owner;
        const repo = payload.repo;
        // Find all workflow runs associated with this check
        const prRelatedWorkflowRuns = await gha_workflow_runs(db).find({
            pr_check_id: checkId,
        }).all();

        if (prRelatedWorkflowRuns.length === 0) {
            this.log.warn(`No workflow runs for check id ${checkId} found in db`);
            return;
        }

        // Update status for each workflow run
        for (const workflowRun of prRelatedWorkflowRuns) {
            if (workflowRun.workflow_run_id) {
                try {
                    const response = await octokit.rest.actions.getWorkflowRun({
                        owner: owner,
                        repo: repo,
                        run_id: Number(workflowRun.workflow_run_id)
                    });
                    const currentStatus = response.data.status;
                    const currentConclusion = response.data.conclusion;
                    const run = await this.withSyncedRunCheck(octokit, owner, repo, workflowRun, currentStatus);
                    if (run.check_run_id) {
                        await this.updateWorkflowRunCheck(
                            octokit,
                            owner,
                            repo,
                            run,
                            currentStatus,
                            currentConclusion
                        );
                    } else {
                        this.log.warn(`Check run id is not exist for workflow run ${workflowRun.pipeline_run_name}`);
                    }
                } catch (error) {
                    this.log.error(error, `Failed to get current status for workflow run ${workflowRun.workflow_run_id}`);
                }
            }
        }

        // Refresh workflow runs data after updates
        const updatedWorkflowRuns = await gha_workflow_runs(db).find({
            pr_check_id: checkId,
        }).all();

        // Get current status for all workflow runs
        const status = this.getStatus(updatedWorkflowRuns);
        const conclusion = this.getConclusion(updatedWorkflowRuns);

        const title = this.getTitleFrom(status);
        const actions = this.getAvailableActions(conclusion);
        const summary = await this.formatGHCheckSummaryAll(octokit, owner, repo, updatedWorkflowRuns);
        const text = await this.existingCheckText(octokit, owner, repo, checkId, prRelatedWorkflowRuns[0].hook);

        // Update the check run with current status
        const params: RestEndpointMethodTypes["checks"]["update"]["parameters"] = {
            owner: owner,
            repo: repo,
            check_run_id: checkId,
            status: status,
            output: {
                title: title,
                summary: summary,
                ...text,
            },
            actions: actions
        };

        // Only add conclusion and completed_at if all workflows are done
        if (status === "completed") {
            params.conclusion = conclusion;
            params.completed_at = new Date().toISOString();
        }

        try {
            await octokit.rest.checks.update(params);
            this.log.info(`Successfully synced status for check id ${checkId}`);
        } catch (error) {
            this.log.error(error, `Failed to sync status for check id ${checkId}`);
        }
    }

    private async cleanupPreviousResultFor(workflowRuns: GhaWorkflowRuns[]) {
        for (const workflowRun of workflowRuns) {
            if (workflowRun.workflow_run_id !== null) {
                await gha_workflow_runs(db).update({workflow_run_id: workflowRun.workflow_run_id}, {
                    workflow_job_id: null,
                    conclusion: null,
                    pr_conclusion: null,
                });
            } else {
                this.log.warn(`Workflow run ${workflowRun.pipeline_run_name} does not have workflow_run_id`);
            }
        }
    }

    async triggerReRunWorkflowRunCheck(octokit: InstanceType<typeof ProbotOctokit>, payload: CheckRunRerequestedEvent) {
        // find all workflow runs with same check_run_id and not in progress
        const checkId = payload.check_run.id;
        const checkRelatedWorkflowRun = await gha_workflow_runs(db).findOne({
            check_run_id: checkId,
            pr_conclusion: not(null)
        });
        if (!checkRelatedWorkflowRun) {
            this.log.warn(`No workflow run for check id ${checkId} and pr_conclusion is not null found in db`);
        } else {
            // create new pr check run
            const pr_check_id = checkRelatedWorkflowRun.pr_check_id;
            if (pr_check_id === null) {
                this.log.warn(`Workflow run ${checkRelatedWorkflowRun.pipeline_run_name} does not have pr_check_id`);
                return;
            }
            if (checkRelatedWorkflowRun.workflow_run_id === null) {
                this.log.warn(`Workflow run ${checkRelatedWorkflowRun.pipeline_run_name} does not have workflow_run_id, nothing to re-run`);
                return;
            }
            await this.cleanupPreviousResultFor([checkRelatedWorkflowRun]);
            await this.reCreatePrCheck(checkRelatedWorkflowRun, octokit, pr_check_id, payload.repository.owner.login, payload.repository.name);
            await this.triggerReRunFor([checkRelatedWorkflowRun], octokit, payload.repository.owner.login, payload.repository.name);
        }
    }

    async findPRStatusCheckIdForCommit(
        octokit: InstanceType<typeof ProbotOctokit>,
        owner: string,
        repo: string,
        sha: string
    ) {
        let checkRuns = [];
        try {
            checkRuns = await octokit.paginate(octokit.rest.checks.listForRef, {
                owner: owner,
                repo: repo,
                ref: sha,
            });
        } catch (e) {
            this.log.error(e, `Failed to get check runs for commit ${sha} in ${owner}/${repo}`);
            return undefined;
        }
        const id = checkRuns.find((checkRun) => checkRun.name === PRCheckName.PRStatus)?.id;
        return id === undefined ? undefined : githubId(id);
    }
}
