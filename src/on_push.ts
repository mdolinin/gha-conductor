import {Logger, ProbotOctokit} from "probot";
import type {components} from "@octokit/openapi-types";
import db, {gha_hooks} from "./db/database.js";
import {GhaHook, GhaLoader, GhaYamlAnnotation} from "./gha_loader.js";
import {HookConfig, mapToHook} from "./hooks.js";
import {evaluatePushConditions, PushFacts} from "./push_conditions.js";

export interface PushCandidate {
    hook: GhaHook;
    config: HookConfig;
}

export interface DraftCandidates {
    /** onPush hooks parsed from the pushed branch's changed hooks files, with `branch` set to that branch */
    drafts: GhaHook[];
    /** hooks files the branch added, modified, removed or renamed (both names): trusted hooks from these are dropped */
    overriddenPaths: Set<string>;
    /** validation failures of the changed hooks files; any failure means no drafts for the push */
    annotations: GhaYamlAnnotation[];
}

type DiffEntry = components["schemas"]["diff-entry"];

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

    /**
     * Draft candidates of a push to a non-default `branch`: the hooks files it changed relative to the default
     * branch (compare `defaultBranch...after`) override the default branch's hooks from those paths, and the
     * onPush hooks of the files that still exist become drafts of `branch`. If any changed hooks file is invalid
     * or can't be fetched, its failures are returned and no drafts are built, but every path stays overridden, so
     * a broken edit never falls back to the default branch's version. A failed compare logs and returns nothing:
     * the overridden paths are unknown, so the trusted hooks run as they are.
     */
    async buildDraftCandidates(octokit: InstanceType<typeof ProbotOctokit>, owner: string, repo: string, defaultBranch: string,
                               branch: string, after: string, hooksFileName: string, loader: GhaLoader): Promise<DraftCandidates> {
        const none: DraftCandidates = {drafts: [], overriddenPaths: new Set(), annotations: []};
        if (branch === defaultBranch) {
            return none;
        }
        let files: DiffEntry[];
        try {
            const {data} = await octokit.rest.repos.compareCommitsWithBasehead({owner, repo, basehead: `${defaultBranch}...${after}`});
            files = data.files ?? [];
        } catch (e) {
            this.log.warn(e, `Failed to compare ${defaultBranch}...${after} in ${owner}/${repo}; no draft onPush hooks for branch ${branch}`);
            return none;
        }
        const isHooksFile = (name: string | undefined): name is string => !!name && name.endsWith(hooksFileName);
        const changed = files.filter(f => isHooksFile(f.filename) || (f.status === "renamed" && isHooksFile(f.previous_filename)));
        const overriddenPaths = new Set(changed.flatMap(f => [f.filename, f.previous_filename].filter(isHooksFile)));
        if (overriddenPaths.size === 0) {
            return none;
        }
        // a renamed file is loaded at its new path; GhaLoader.loadGhaHooks would otherwise only drop the old one
        const present = changed.filter(f => f.status !== "removed" && isHooksFile(f.filename))
            .map(f => f.status === "renamed" ? {...f, status: "modified" as const} : f);
        const annotations = await loader.validateGhaYamlFiles(octokit, hooksFileName, present, [...overriddenPaths]);
        if (annotations.length > 0) {
            return {drafts: [], overriddenPaths, annotations};
        }
        const {hooks, hookFilesModified} = await loader.loadGhaHooks(octokit, hooksFileName, present);
        const unloaded = present.filter(f => !hookFilesModified.has(f.filename));
        if (unloaded.length > 0) {
            return {
                drafts: [], overriddenPaths, annotations: unloaded.map(f => ({
                    annotation_level: "failure" as const,
                    message: `Could not load ${f.filename} at ${after}`,
                    path: f.filename,
                    start_line: 1,
                    end_line: 1,
                    start_column: 1,
                    end_column: 1,
                })),
            };
        }
        const drafts = hooks
            .filter(h => h.hook === "onPush" && h.push_trigger_conditions)
            .map(h => ({...h, repo_full_name: `${owner}/${repo}`, branch, branch_head_sha: after}));
        return {drafts, overriddenPaths, annotations: []};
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
