import {Logger, ProbotOctokit} from "probot";

export interface BaseBranchTrust {
    trusted: boolean;
    reason: string;
}

const DEFAULT_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 1000;

function httpStatus(error: unknown): number | undefined {
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === "number" ? status : undefined;
}

/** GitHub's 403 when the app lacks a permission, as opposed to a rate limit or an outage. */
function isMissingPermission(error: unknown): boolean {
    const message = (error as { message?: unknown } | null)?.message;
    return httpStatus(error) === 403 && typeof message === "string"
        && message.includes("Resource not accessible by integration");
}

/**
 * Decides whether a pull request's base branch is trusted to define the hooks that run for it.
 * A PR can target any branch its author can push to, so a base branch's cached hooks are only as
 * reviewed as that branch: it is trusted if it is the repository's default branch, or if a pull request
 * with at least one approving review is required to change it (an active ruleset, or classic branch protection).
 * Fails closed: an API error makes the base untrusted. Definitive answers (including a missing Administration
 * permission for classic branch protection) are cached for a short time; other errors are not.
 */
export class BaseBranchTrustChecker {
    private readonly log: Logger;
    private readonly ttlMs: number;
    private readonly now: () => number;
    private readonly cache = new Map<string, { result: BaseBranchTrust; expiresAt: number }>();

    constructor(log: Logger, ttlMs: number = DEFAULT_TTL_MS, now: () => number = Date.now) {
        this.log = log;
        this.ttlMs = ttlMs;
        this.now = now;
    }

    async check(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                branch: string, defaultBranch: string): Promise<BaseBranchTrust> {
        if (branch === defaultBranch) {
            return {trusted: true, reason: "default branch"};
        }
        const key = `${owner}/${repo}:${branch}`;
        const cached = this.cache.get(key);
        if (cached && cached.expiresAt > this.now()) {
            return cached.result;
        }
        const result = await this.lookup(octokit, owner, repo, branch);
        if (result !== undefined) {
            this.remember(key, result);
            return result;
        }
        return {trusted: false, reason: "its protection could not be read"};
    }

    /** Returns undefined when the protection could not be determined (not cached, treated as untrusted). */
    private async lookup(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string,
                         branch: string): Promise<BaseBranchTrust | undefined> {
        // Active rulesets that apply to the branch; readable with the Metadata permission every app has.
        try {
            const rules = await octokit.paginate(octokit.rest.repos.getBranchRules, {owner, repo, branch, per_page: 100});
            const requiresReview = rules.some(rule => rule.type === "pull_request"
                && (rule.parameters?.required_approving_review_count ?? 0) >= 1);
            if (requiresReview) {
                return {trusted: true, reason: "a ruleset requires pull request review"};
            }
        } catch (error) {
            this.log.error(error, `Failed to read rulesets for branch ${branch} in ${owner}/${repo}`);
            return undefined;
        }
        // Classic branch protection; reading it needs the Administration (read) permission.
        try {
            const protection = await octokit.rest.repos.getBranchProtection({owner, repo, branch});
            const reviews = protection.data.required_pull_request_reviews;
            if (reviews && (reviews.required_approving_review_count ?? 0) >= 1) {
                return {trusted: true, reason: "branch protection requires pull request review"};
            }
            return {trusted: false, reason: "it does not require pull request review"};
        } catch (error) {
            if (httpStatus(error) === 404) {
                return {trusted: false, reason: "it does not require pull request review"};
            }
            if (isMissingPermission(error)) {
                // a lasting answer, so it is cached and logged once per TTL rather than as an error on every event
                this.log.warn(`Cannot read branch protection of ${branch} in ${owner}/${repo}: the app lacks the `
                    + `Administration (read) permission; only rulesets count for it`);
                return {trusted: false, reason: "no ruleset requires pull request review, and its branch protection "
                        + "cannot be read without the Administration (read) permission"};
            }
            this.log.error(error, `Failed to read branch protection for branch ${branch} in ${owner}/${repo}`);
            return undefined;
        }
    }

    private remember(key: string, result: BaseBranchTrust) {
        const now = this.now();
        if (this.cache.size >= MAX_CACHE_ENTRIES) {
            for (const [k, v] of this.cache) {
                if (v.expiresAt <= now) {
                    this.cache.delete(k);
                }
            }
            if (this.cache.size >= MAX_CACHE_ENTRIES) {
                this.cache.clear();
            }
        }
        this.cache.set(key, {result, expiresAt: now + this.ttlMs});
    }
}
