import {Logger, ProbotOctokit} from "probot";
import {GhaHook} from "./gha_loader.js";
import {DirectPush} from "./direct_push.js";
import {evaluatePushConditions, PushFacts} from "./push_conditions.js";

type Octokit = InstanceType<typeof ProbotOctokit>;

export const REPLAY_PUSHES = 20;
const ACTIVITY_PAGE_SIZE = 100;
const ACTIVITY_MAX_PAGES = 3;
const SHA_LENGTH = 7;

interface ReplayedPush {
    sha: string;
    facts: PushFacts;
}

/** Replays changed onPush hooks against the last pushes to a branch. Dispatches nothing. */
export class PushReplay {
    private readonly directPush: DirectPush;

    constructor(private readonly log: Logger) {
        this.directPush = new DirectPush(log);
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
        for (const entry of entries) {
            if (await this.directPush.isPullRequestMerge(octokit, owner, repo, entry.after, baseBranch)) {
                continue;
            }
            try {
                const {data} = await octokit.rest.repos.compareCommitsWithBasehead({
                    owner, repo, basehead: `${entry.before}...${entry.after}`,
                });
                pushes.push({
                    sha: entry.after,
                    facts: {
                        branch: baseBranch,
                        pusher: entry.actor?.login ?? "",
                        files: (data.files ?? []).map(f => f.filename),
                        messages: (data.commits ?? []).map(c => c.commit.message),
                    },
                });
            } catch (error) {
                this.log.warn(`Replay compare ${entry.before}...${entry.after} failed for ${owner}/${repo}: ${error}`);
                skipped++;
            }
        }
        if (pushes.length === 0 && skipped === 0) {
            return `no recent pushes to ${baseBranch}`;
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
        for (let page = 0; page < ACTIVITY_MAX_PAGES && pushes.length < REPLAY_PUSHES; page++) {
            const resp = await octokit.request("GET /repos/{owner}/{repo}/activity", {
                owner, repo, ref: branch, per_page: ACTIVITY_PAGE_SIZE, ...cursor,
            });
            for (const entry of resp.data as ActivityEntry[]) {
                if ((entry.activity_type === "push" || entry.activity_type === "force_push") && pushes.length < REPLAY_PUSHES) {
                    pushes.push(entry);
                }
            }
            const next = nextCursor(resp.headers?.link);
            if (!next) {
                break;
            }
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
    actor?: {login: string} | null;
}

/** The activity API pages by cursor: pulls the `after` cursor out of the Link header's rel="next" URL. */
function nextCursor(link: string | undefined): Record<string, string> | undefined {
    const match = link?.split(",").find(part => part.includes('rel="next"'));
    const url = match?.match(/<([^>]+)>/)?.[1];
    if (!url) {
        return undefined;
    }
    const after = new URL(url).searchParams.get("after");
    return after ? {after} : undefined;
}
