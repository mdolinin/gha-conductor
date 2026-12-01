import {Logger, ProbotOctokit} from "probot";
import {GhaHook} from "./gha_loader.js";
import {DirectPush} from "./direct_push.js";
import {evaluatePushConditions, PushFacts} from "./push_conditions.js";

type Octokit = InstanceType<typeof ProbotOctokit>;

export const REPLAY_PUSHES = 20;
const ACTIVITY_PAGE_SIZE = 100;
const ACTIVITY_MAX_PAGES = 3;
const SHA_LENGTH = 7;
/** default number of pushes whose replay facts are kept in memory; ONPUSH_REPLAY_CACHE_SIZE overrides, 0 disables */
export const DEFAULT_REPLAY_CACHE_SIZE = 1000;
/** a "not a PR merge" answer is cached only for pushes older than this: the commit -> PR lookup lags right after a merge */
export const PR_LOOKUP_SETTLE_MS = 10 * 60 * 1000;

interface ReplayedPush {
    sha: string;
    facts: PushFacts;
}

/** What one past push contributes to a replay. A push is identified by its before...after shas, so this never goes stale. */
interface CachedPush {
    prMerge: boolean;
    /** undefined until the push is known not to be a PR merge */
    facts?: Omit<PushFacts, "branch">;
}

export function replayCacheSize(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.ONPUSH_REPLAY_CACHE_SIZE;
    if (raw === undefined || raw.trim() === "") {
        return DEFAULT_REPLAY_CACHE_SIZE;
    }
    const size = Number(raw);
    return Number.isInteger(size) && size >= 0 ? size : DEFAULT_REPLAY_CACHE_SIZE;
}

/** Replays changed onPush hooks against the last pushes to a branch. Dispatches nothing. */
export class PushReplay {
    private readonly directPush: DirectPush;
    /** LRU by insertion order, keyed by repo, branch and before...after; in-memory per process, cleared on restart */
    private readonly cache = new Map<string, CachedPush>();

    constructor(private readonly log: Logger, private readonly cacheSize: number = replayCacheSize()) {
        this.directPush = new DirectPush(log);
    }

    private cacheGet(key: string): CachedPush | undefined {
        const hit = this.cache.get(key);
        if (hit) {
            // refresh recency
            this.cache.delete(key);
            this.cache.set(key, hit);
        }
        return hit;
    }

    private cacheSet(key: string, value: CachedPush): void {
        if (this.cacheSize <= 0) {
            return;
        }
        this.cache.delete(key);
        this.cache.set(key, value);
        while (this.cache.size > this.cacheSize) {
            this.cache.delete(this.cache.keys().next().value!);
        }
    }

    /** One push's PR-merge verdict and facts, from the cache or from GitHub. Throws when the compare fails. */
    private async lookupPush(octokit: Octokit, owner: string, repo: string, branch: string, entry: ActivityEntry,
                             now: number): Promise<CachedPush> {
        const key = `${owner}/${repo}\u0000${branch}\u0000${entry.before}...${entry.after}`;
        const cached = this.cacheGet(key);
        if (cached) {
            return cached;
        }
        const settled = entry.timestamp !== undefined && now - Date.parse(entry.timestamp) >= PR_LOOKUP_SETTLE_MS;
        const prMerge = await this.directPush.pullRequestMergeStatus(octokit, owner, repo, entry.after, branch);
        if (prMerge !== false) {
            // a failed lookup counts as a PR merge (fail closed) but is not cached, so the next replay asks again
            const result = {prMerge: true};
            if (prMerge === true) {
                this.cacheSet(key, result);
            }
            return result;
        }
        const {data} = await octokit.rest.repos.compareCommitsWithBasehead({
            owner, repo, basehead: `${entry.before}...${entry.after}`,
        });
        const result: CachedPush = {
            prMerge: false,
            facts: {
                pusher: entry.actor?.login ?? "",
                files: (data.files ?? []).map(f => f.filename),
                messages: (data.commits ?? []).map(c => c.commit.message),
            },
        };
        // a recent push may still turn out to be a PR merge once GitHub links the commit, so it is looked up again
        if (settled) {
            this.cacheSet(key, result);
        }
        return result;
    }

    /** hooks: onPush hooks from the PR's changed files whose branchMatchesAny matches baseBranch. Returns markdown. */
    async replay(octokit: Octokit, owner: string, repo: string, baseBranch: string, hooks: GhaHook[]): Promise<string> {
        let entries: ActivityEntry[];
        try {
            entries = await this.fetchPushes(octokit, owner, repo, baseBranch);
        } catch (error) {
            this.log.warn(`Replay activity request failed for ${owner}/${repo}@${baseBranch}: ${error}`);
            return `replay unavailable: ${error instanceof Error ? error.message : String(error)}`;
        }
        const pushes: ReplayedPush[] = [];
        let skipped = 0;
        const now = Date.now();
        for (const entry of entries) {
            try {
                const push = await this.lookupPush(octokit, owner, repo, baseBranch, entry, now);
                if (push.prMerge || !push.facts) {
                    continue;
                }
                pushes.push({sha: entry.after, facts: {branch: baseBranch, ...push.facts}});
            } catch (error) {
                this.log.warn(`Replay compare ${entry.before}...${entry.after} failed for ${owner}/${repo}: ${error}`);
                skipped++;
            }
        }
        if (pushes.length === 0) {
            return skipped === 0 ? `no recent pushes to ${baseBranch}` : `no pushes could be evaluated (skipped: ${skipped} (compare failed))`;
        }
        const lines = hooks.map(hook => this.summarize(hook, pushes));
        if (skipped > 0) {
            lines.push(`skipped: ${skipped} (compare failed)`);
        }
        return lines.join("\n");
    }

    private summarize(hook: GhaHook, pushes: ReplayedPush[]): string {
        const conditions = hook.push_trigger_conditions;
        const total = pushes.length;
        const fired: string[] = [];
        const misses = new Map<string, number>();
        for (const push of pushes) {
            const verdict = conditions ? evaluatePushConditions(conditions, push.facts) : {fired: false, reason: "no conditions"};
            if (verdict.fired) {
                fired.push(`${push.sha.slice(0, SHA_LENGTH)} (${verdict.reason})`);
            } else {
                misses.set(verdict.reason, (misses.get(verdict.reason) ?? 0) + 1);
            }
        }
        if (fired.length === 0) {
            const [topMiss] = [...misses.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
            return `\`${hook.hook_name}\` would have fired on 0 of ${total}${topMiss ? `; most common miss: ${topMiss}` : ""}`;
        }
        return `\`${hook.hook_name}\` would have fired on ${fired.length} of ${total} recent pushes: ${fired.join(", ")}`;
    }

    /** Collects up to REPLAY_PUSHES push/force_push entries, newest first, reading pages only as needed. */
    private async fetchPushes(octokit: Octokit, owner: string, repo: string, branch: string): Promise<ActivityEntry[]> {
        const pushes: ActivityEntry[] = [];
        let cursor: Record<string, string> = {};
        const seen = new Set<string>();
        for (let page = 0; page < ACTIVITY_MAX_PAGES && pushes.length < REPLAY_PUSHES; page++) {
            let resp;
            try {
                resp = await octokit.request("GET /repos/{owner}/{repo}/activity", {
                    owner, repo, ref: branch, per_page: ACTIVITY_PAGE_SIZE, ...cursor,
                });
            } catch (error) {
                if (page === 0) {
                    throw error;
                }
                this.log.warn(`Replay activity page ${page + 1} failed for ${owner}/${repo}@${branch}, using ${pushes.length} pushes: ${error}`);
                break;
            }
            const data: unknown = resp.data;
            if (!Array.isArray(data)) {
                if (page === 0) {
                    throw new Error("unexpected activity response");
                }
                break;
            }
            for (const entry of data as ActivityEntry[]) {
                if ((entry.activity_type === "push" || entry.activity_type === "force_push") && pushes.length < REPLAY_PUSHES) {
                    pushes.push(entry);
                }
            }
            const next = nextCursor(resp.headers?.link);
            if (!next || seen.has(next.after)) {
                break;
            }
            seen.add(next.after);
            cursor = next;
        }
        return pushes;
    }

    /** Creates the informational onpush-replay check on the PR head. Never throws. */
    async createCheck(octokit: Octokit, owner: string, repo: string, headSha: string, summary: string): Promise<void> {
        try {
            await octokit.rest.checks.create({
                owner, repo,
                name: "onpush-replay",
                head_sha: headSha,
                status: "completed",
                conclusion: "neutral",
                output: {title: "onPush replay", summary},
            });
        } catch (error) {
            this.log.error(error, `Failed to create onpush-replay check for ${owner}/${repo}@${headSha}`);
        }
    }
}

interface ActivityEntry {
    activity_type: string;
    before: string;
    after: string;
    timestamp?: string;
    actor?: {login: string} | null;
}

/** The activity API pages by cursor: pulls the `after` cursor out of the Link header's rel="next" URL. */
function nextCursor(link: string | undefined): {after: string} | undefined {
    const match = link?.split(",").find(part => part.includes('rel="next"'));
    const url = match?.match(/<([^>]+)>/)?.[1];
    if (!url) {
        return undefined;
    }
    try {
        const after = new URL(url).searchParams.get("after");
        return after ? {after} : undefined;
    } catch {
        return undefined;
    }
}
