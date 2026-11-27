import {Logger, ProbotOctokit} from "probot";
import type {components as webhooks} from "@octokit/openapi-webhooks-types";
import db, {gha_hooks} from "./db/database.js";
import {GhaHook} from "./gha_loader.js";
import {mapToHook, matchHooksByFiles} from "./hooks.js";

type PushEvent = webhooks["schemas"]["webhook-push"];

const ZERO_SHA = "0".repeat(40);
const COMPARE_PAGE_SIZE = 100;
const COMPARE_COMMIT_THRESHOLD = 20;
const COMPARE_MAX_PAGES = 10;
const COMPARE_MAX_FILES = 300;

export interface PushChanges {
    files: string[];
    messages: string[];
}

/**
 * Push-only steps for direct-push triggers of onBranchMerge hooks: candidate snapshot, PR-merge
 * detection, changed files/messages collection and filtering.
 */
export class DirectPush {
    constructor(private readonly log: Logger) {
    }

    /** Hooks of the pushed branch whose directPush pushers list contains the pusher (exact match), grouped by prefix. */
    async findCandidateHooks(repoFullName: string, branch: string, pusher: string): Promise<Map<string, GhaHook[]>> {
        const rows = await gha_hooks(db).find({
            repo_full_name: repoFullName,
            branch: branch,
            hook: "onBranchMerge",
            destination_branch_matcher: branch,
        }).all();
        const groups = new Map<string, GhaHook[]>();
        for (const row of rows) {
            if (!row.direct_push_pushers?.includes(pusher)) {
                continue;
            }
            const hook = mapToHook(row);
            const group = groups.get(hook.pipeline_unique_prefix);
            if (group) {
                group.push(hook);
            } else {
                groups.set(hook.pipeline_unique_prefix, [hook]);
            }
        }
        return groups;
    }

    /** True when the commit is the merge commit of a merged PR into the branch. Fails closed (true) on API errors. */
    async isPullRequestMerge(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string, sha: string, branch: string): Promise<boolean> {
        try {
            const {data} = await octokit.rest.repos.listPullRequestsAssociatedWithCommit({owner, repo, commit_sha: sha});
            return data.some(pr => !!pr.merged_at && pr.merge_commit_sha === sha && pr.base.ref === branch);
        } catch (error) {
            this.log.warn(`Failed to list pull requests for commit ${sha} in ${owner}/${repo}, treating push as a PR merge: ${error}`);
            return true;
        }
    }

    async collectChanges(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string, payload: PushEvent): Promise<PushChanges> {
        const useCompare = payload.before !== ZERO_SHA
            && (payload.commits.length >= COMPARE_COMMIT_THRESHOLD || payload.forced);
        if (useCompare) {
            try {
                return await this.compare(octokit, owner, repo, payload.before, payload.after);
            } catch (error) {
                this.log.warn(`Compare ${payload.before}...${payload.after} failed for ${owner}/${repo}, using push payload commits: ${error}`);
            }
        }
        const files = new Set<string>();
        for (const commit of payload.commits) {
            [...(commit.added ?? []), ...(commit.modified ?? []), ...(commit.removed ?? [])].forEach(f => files.add(f));
        }
        return {files: [...files], messages: payload.commits.map(c => c.message)};
    }

    private async compare(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string, before: string, after: string): Promise<PushChanges> {
        const files = new Set<string>();
        const messages: string[] = [];
        // pagination applies to commits; files are listed on the first page (max 300 for the whole comparison)
        for (let page = 1; page <= COMPARE_MAX_PAGES; page++) {
            const {data} = await octokit.rest.repos.compareCommitsWithBasehead({
                owner, repo, basehead: `${before}...${after}`, per_page: COMPARE_PAGE_SIZE, page,
            });
            const pageFiles = data.files ?? [];
            if (page === 1 && pageFiles.length >= COMPARE_MAX_FILES) {
                this.log.warn(`Compare ${before}...${after} returned ${pageFiles.length} files for ${owner}/${repo}, the list may be truncated`);
            }
            pageFiles.forEach(f => files.add(f.filename));
            data.commits.forEach(c => messages.push(c.commit.message));
            if (data.commits.length < COMPARE_PAGE_SIZE) {
                break;
            }
        }
        return {files: [...files], messages};
    }

    /** File matching, then drops hooks that require a commit message marker no message contains. */
    filter(candidates: Map<string, GhaHook[]>, files: string[], messages: string[]): Set<GhaHook> {
        const matched = matchHooksByFiles(candidates, files, this.log);
        const result = new Set<GhaHook>();
        for (const hook of matched) {
            const matchers = hook.direct_push_message_matchers;
            if (matchers && !matchers.some(m => messages.some(msg => msg.includes(m)))) {
                this.log.info(`Hook ${hook.pipeline_unique_prefix} skipped: no commit message contains any of its markers`);
                continue;
            }
            result.add(hook);
        }
        return result;
    }
}
