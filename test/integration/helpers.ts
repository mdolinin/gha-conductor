import {load} from "js-yaml";
import pino from "pino";
import db, {gha_hooks, sql} from "../../src/db/database.js";
import {GhaHook, GhaLoader} from "../../src/gha_loader.js";
import type {TheRootSchema} from "../../src/gha_yaml.js";

export const REPO = "example-org/example-repo";
export const silentLog = pino({level: "silent"}) as any;

export async function resetDb() {
    await db.query(sql`TRUNCATE gha_hooks, gha_workflow_runs RESTART IDENTITY`);
}

/** Parses a hooks file the same way the loader does and inserts the resulting rows. */
export async function seedHooks(yaml: string, opts: { branch?: string, branchHeadSha?: string, path?: string } = {}): Promise<GhaHook[]> {
    const loader = new GhaLoader(silentLog);
    const hooks: GhaHook[] = (loader as any).getGhaHooks(load(yaml) as TheRootSchema, opts.path ?? "apps/example-app/.gha.yaml",
        REPO, opts.branch ?? "main", opts.branchHeadSha);
    for (const hook of hooks) {
        await gha_hooks(db).insert(hook);
    }
    return hooks;
}

export function hooksYaml(directPush: string): string {
    return `
moduleName: example-app
teamNamespace: platform

onPullRequest: []

onBranchMerge:
  - name: deploy
    pipelineRef:
      name: deploy
    pipelineRunValues:
      params:
        COMMAND: make deploy
    triggerConditions:
      destinationBranchMatchesAny:
        - main
        - release
      fileChangesMatchAny:
        - "apps/example-app/**"
${directPush}`;
}

export const DIRECT_PUSH = `      directPush:
        pusherIsAny:
          - release-bot
        commitMessageContainsAny:
          - "bump image"
`;

export const ON_PUSH_YAML = `
moduleName: example-app
teamNamespace: platform

onPush:
  - name: on-push
    pipelineRef:
      name: deploy
    pipelineRunValues:
      params:
        COMMAND: make deploy
    triggerConditions:
      branchMatchesAny:
        - main
      fileChangesMatchAny:
        - "./src/**"
      anyOf:
        - pusherIsAny:
            - release-bot
        - commitMessageContainsAny:
            - "bump image"
`;
