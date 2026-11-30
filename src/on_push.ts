import {Logger} from "probot";
import db, {gha_hooks} from "./db/database.js";
import {GhaHook} from "./gha_loader.js";
import {HookConfig, mapToHook} from "./hooks.js";
import {evaluatePushConditions, PushFacts} from "./push_conditions.js";

export interface PushCandidate {
    hook: GhaHook;
    config: HookConfig;
}

export interface PushEvaluation {
    fired: { candidate: PushCandidate, reason: string }[];
    skipped: { candidate: PushCandidate, reason: string }[];
}

/** Push-only steps for onPush hooks: trusted candidate lookup, condition evaluation and reason formatting. */
export class OnPush {
    constructor(private readonly log: Logger) {
    }

    /** onPush rows of the default branch, one GhaHook per hook. */
    async findTrustedHooks(repoFullName: string, defaultBranch: string): Promise<GhaHook[]> {
        const rows = await gha_hooks(db).find({
            repo_full_name: repoFullName,
            branch: defaultBranch,
            hook: "onPush",
        }).all();
        const hooks: GhaHook[] = [];
        for (const row of rows) {
            const hook = mapToHook(row);
            if (!hook.push_trigger_conditions) {
                this.log.warn(`onPush hook ${hook.hook_name} of ${repoFullName} has no trigger conditions, skipping`);
                continue;
            }
            hooks.push(hook);
        }
        return hooks;
    }

    /** True when the branch has any cached hook rows (of any type), i.e. it has been loaded. */
    async hasHooksForBranch(repoFullName: string, branch: string): Promise<boolean> {
        return await gha_hooks(db).count({repo_full_name: repoFullName, branch}) > 0;
    }

    /** Each candidate lands in exactly one of fired/skipped; a repeated prefix+config is dropped. */
    evaluate(candidates: PushCandidate[], facts: PushFacts): PushEvaluation {
        const evaluation: PushEvaluation = {fired: [], skipped: []};
        const seen = new Set<string>();
        for (const candidate of candidates) {
            const key = `${candidate.hook.pipeline_unique_prefix}\u0000${candidate.config}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            const conds = candidate.hook.push_trigger_conditions;
            if (!conds) {
                evaluation.skipped.push({candidate, reason: "no trigger conditions"});
                continue;
            }
            const verdict = evaluatePushConditions(conds, facts);
            (verdict.fired ? evaluation.fired : evaluation.skipped).push({candidate, reason: verdict.reason});
        }
        return evaluation;
    }

    /** Markdown for the check's output.text: triggered hooks with reasons, then not triggered ones. */
    formatReasons(evaluation: PushEvaluation, config: HookConfig): string {
        const lines: string[] = [];
        if (config === "draft") {
            lines.push("These hooks come from unmerged config on this branch.", "");
        }
        const section = (title: string, items: PushEvaluation["fired"]) => {
            if (items.length === 0) return;
            lines.push(`### ${title}`, "");
            for (const {candidate, reason} of items) {
                lines.push(`- ${candidate.hook.hook_name}: ${reason}`);
            }
            lines.push("");
        };
        section("Triggered", evaluation.fired);
        section("Not triggered", evaluation.skipped);
        return lines.join("\n").trimEnd();
    }
}
