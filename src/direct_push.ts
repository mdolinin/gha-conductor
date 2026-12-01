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

    /**
     * Drops candidates whose snapshot is newer than `before`, so a push is never authorized by hooks that a later
     * state of the branch loaded. A row's branch_head_sha is the sha the cache was loaded at; it only advances when
     * hook files change, so `before` may be equal to it or ahead of it. Candidates cached at `after` (this push
     * already reloaded them), with `before` behind or diverged from the cached sha, or whose compare call fails
     * (fail closed) are dropped. Rows without branch_head_sha (loaded before it was recorded) are kept. A push
     * that creates the branch (`before` all zeros) has no pre-push config, so every candidate is dropped.
     */
    async dropNewerThanBefore(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                              candidates: Map<string, GhaHook[]>, before: string, after: string): Promise<Map<string, GhaHook[]>> {
        if (before === ZERO_SHA) {
            this.log.info(`Push to a new branch in ${owner}/${repo} has no pre-push config. No direct push hooks will be triggered`);
            return new Map();
        }
        const accepted = new Map<string, boolean>();
        for (const hooks of candidates.values()) {
            for (const hook of hooks) {
                const cached = hook.branch_head_sha;
                if (cached && !accepted.has(cached)) {
                    accepted.set(cached, await this.isCachedAtOrBefore(octokit, owner, repo, cached, before, after));
                }
            }
        }
        const result = new Map<string, GhaHook[]>();
        let legacyWarned = false;
        for (const [prefix, hooks] of candidates) {
            const kept = hooks.filter(hook => {
                if (!hook.branch_head_sha) {
                    if (!legacyWarned) {
                        this.log.warn(`Direct push hooks in ${owner}/${repo} have no recorded branch head sha; accepting them without a snapshot age check`);
                        legacyWarned = true;
                    }
                    return true;
                }
                return accepted.get(hook.branch_head_sha) === true;
            });
            if (kept.length > 0) {
                result.set(prefix, kept);
            }
        }
        return result;
    }

    private async isCachedAtOrBefore(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                                     cached: string, before: string, after: string): Promise<boolean> {
        if (cached === after) {
            this.log.warn(`Direct push hooks in ${owner}/${repo} were loaded at the pushed commit ${after}, not before it; dropping them`);
            return false;
        }
        try {
            const {data} = await octokit.rest.repos.compareCommitsWithBasehead({owner, repo, basehead: `${cached}...${before}`, per_page: 1});
            if (data.status === "identical" || data.status === "ahead") {
                return true;
            }
            this.log.warn(`Direct push hooks in ${owner}/${repo} were loaded at ${cached}, which is not at or before ${before} (${data.status}); dropping them`);
        } catch (error) {
            this.log.warn(`Compare ${cached}...${before} failed for ${owner}/${repo}, dropping direct push hooks loaded at ${cached}: ${error}`);
        }
        return false;
    }

    /** True when the commit is the merge commit of a merged PR into the branch. Fails closed (true) on API errors. */
    async isPullRequestMerge(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string, sha: string, branch: string): Promise<boolean> {
        return await this.pullRequestMergeStatus(octokit, owner, repo, sha, branch) ?? true;
    }

    /** Like isPullRequestMerge, but undefined (logged) when the lookup fails, so callers can tell a failure apart. */
    async pullRequestMergeStatus(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string, sha: string, branch: string): Promise<boolean | undefined> {
        try {
            const {data} = await octokit.rest.repos.listPullRequestsAssociatedWithCommit({owner, repo, commit_sha: sha});
            return data.some(pr => !!pr.merged_at && pr.merge_commit_sha === sha && pr.base.ref === branch);
        } catch (error) {
            this.log.warn(`Failed to list pull requests for commit ${sha} in ${owner}/${repo}, treating push as a PR merge: ${error}`);
            return undefined;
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

    /** True when the hooks file of any candidate is among the changed files. */
    touchesHookFiles(candidates: Map<string, GhaHook[]>, files: string[]): boolean {
        const changed = new Set(files);
        for (const hooks of candidates.values()) {
            if (hooks.some(hook => hook.path_to_gha_yaml !== undefined && changed.has(hook.path_to_gha_yaml))) {
                return true;
            }
        }
        return false;
    }

    /** Waits between PR lookups; a method so tests can stub it. */
    sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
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
