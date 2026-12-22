import {vi, describe, afterEach, expect, it} from "vitest";
import {Hooks} from "../src/hooks.js";
import {HookType} from "../src/__generated__/_enums.js";
import {GhaHook} from "../src/gha_loader.js";
import {Logger} from "probot";
import {gha_workflow_runs} from "../src/db/database.js";

const insertMock = vi.fn().mockImplementation((record) => [{id: 42, ...record}]);
const updateMock = vi.fn();
const findAllMock = vi.fn().mockImplementation(() => {
    return [
        {
            file_changes_matcher: "file1",
            pipeline_unique_prefix: "pipeline_unique_prefix"
        },
        {
            file_changes_matcher: "file2",
            pipeline_unique_prefix: "pipeline_unique_prefix"
        }
    ]

});
const selectMock = vi.fn().mockImplementation(() => {
    return {
        all: findAllMock
    }

});
const findMock = vi.fn().mockImplementation(() => {
    return {
        select: selectMock,
        all: findAllMock
    }
});

const existingRunsMock = vi.fn().mockResolvedValue([]);
const runsFindMock = vi.fn().mockImplementation(() => ({orderByDesc: () => ({all: existingRunsMock})}));
const txQueryMock = vi.fn().mockResolvedValue([]);
const txMock = {query: txQueryMock};
const dbTxMock = vi.fn().mockImplementation(async (fn) => fn(txMock));

vi.mock('../src/db/database', async (importOriginal) => {
    const mod = await importOriginal();
    return {
        // @ts-ignore
        ...mod,
        default: {tx: (fn: any) => dbTxMock(fn), query: vi.fn()},
        gha_hooks: vi.fn(() => {
            return {
                find: findMock,
            };
        }),
        gha_workflow_runs: vi.fn(() => {
            return {
                insert: insertMock,
                update: updateMock,
                find: runsFindMock,
            };
        }),
    }
});

const logMock = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
};

const workflowYamlValid = `
name: pipeline_name_1
on:
  workflow_dispatch:
    inputs:
      PIPELINE_NAME:
        required: true
      COMMAND:
        required: false
        default: "command1"
      SERIALIZED_VARIABLES:
        required: true
`;

describe('gha hooks', () => {
    const hooks = new Hooks(logMock as unknown as Logger);

    afterEach(() => {
        vi.clearAllMocks();
    });

    it('find hooks to trigger, when matched files changed on branch merge and no hooks changed in PR', async () => {
        const hook = {
            file_changes_matcher: "file1",
            pipeline_unique_prefix: "pipeline_unique_prefix",
        };
        const triggeredHooks = await hooks.filterTriggeredHooks(
            "repo_full_name", "onBranchMerge", ["file1", "file2"], "baseBranch",
            {hooks: [], hookFilesModified: new Set([])});
        expect(triggeredHooks).toEqual(new Set([hook]));
        expect(findMock).toHaveBeenCalledWith(
            {
                repo_full_name: "repo_full_name",
                branch: "baseBranch",
                hook: "onBranchMerge",
                destination_branch_matcher: "baseBranch",
                path_to_gha_yaml: expect.objectContaining({
                    "__query": expect.anything(),
                    "__special": {
                        query: expect.anything(),
                        type: "not",
                    }
                })
            }
        );
        expect(findAllMock).toHaveBeenCalledTimes(1);
    });

    describe('an open PR runs only its base branch hooks', () => {
        const hookFile = "namespace1/module1/.gha.yaml";
        const prOctokit = (dispatch: any) => ({
            rest: {
                actions: {
                    createWorkflowDispatch: dispatch,
                    getWorkflow: vi.fn().mockResolvedValue({status: 200, data: {state: "active", path: ".github/workflows/build.yaml"}})
                },
                repos: {
                    getContent: vi.fn().mockResolvedValue({
                        status: 200,
                        data: {content: Buffer.from(workflowYamlValid).toString('base64')}
                    })
                }
            }
        });
        const pull_request = {
            merged: false,
            number: 7,
            head: {ref: "feature", sha: "head_sha"},
            base: {
                ref: "main", sha: "base_sha",
                repo: {default_branch: "main", name: "repo_name", owner: {login: "owner_login"}}
            }
        };
        // as stored for the base branch
        const baseRow = (hook: HookType, extra: Record<string, unknown> = {}) => ({
            repo_full_name: "owner_login/repo_name",
            branch: "main",
            file_changes_matcher: "namespace1/module1/**",
            destination_branch_matcher: null,
            hook,
            hook_name: "build",
            path_to_gha_yaml: hookFile,
            pipeline_unique_prefix: "namespace1-module1-build",
            pipeline_name: "build",
            pipeline_ref: null,
            pipeline_params: {COMMAND: "build"},
            shared_params: {},
            slash_command: null,
            ...extra,
        });
        // the same hook as the PR's own edited hooks file defines it
        const prHook = (hook: HookType, extra: Partial<GhaHook> = {}): GhaHook => ({
            repo_full_name: "",
            branch: "",
            file_changes_matcher: "namespace1/module1/**",
            destination_branch_matcher: null,
            hook,
            hook_name: "build",
            path_to_gha_yaml: hookFile,
            pipeline_unique_prefix: "namespace1-module1-build",
            pipeline_name: "build",
            pipeline_ref: "feature",
            pipeline_params: {COMMAND: "publish apply"},
            shared_params: {},
            slash_command: undefined,
            ...extra,
        });
        const changedInPR = (hooks: GhaHook[]) => ({hooks, hookFilesModified: new Set([hookFile])});

        it('a PR that edits its hooks file gets the base branch hooks; its changed command and ref are ignored', async () => {
            findAllMock.mockResolvedValueOnce([baseRow("onPullRequest")]);
            const triggered = await hooks.filterTriggeredHooks("owner_login/repo_name", "onPullRequest",
                [hookFile, "namespace1/module1/src/main.ts"], "main", changedInPR([prHook("onPullRequest")]));
            expect([...triggered]).toEqual([expect.objectContaining({
                pipeline_params: {COMMAND: "build"},
                pipeline_ref: undefined,
                branch: "main",
            })]);
            // the base branch's hooks of the edited file are not excluded
            expect(findMock).toHaveBeenCalledWith({repo_full_name: "owner_login/repo_name", branch: "main", hook: "onPullRequest"});

            const dispatch = vi.fn().mockResolvedValue({status: 204});
            // @ts-ignore
            await hooks.runWorkflow(prOctokit(dispatch), pull_request, "opened", triggered, "merge_sha", 1);
            expect(dispatch).toHaveBeenCalledTimes(1);
            const {ref, inputs} = dispatch.mock.calls[0][0];
            expect(ref).toBe("main");
            expect(JSON.parse(inputs.SERIALIZED_VARIABLES).COMMAND).toBe("build");
        });

        it('a hook the PR adds to its hooks file does not run', async () => {
            findAllMock.mockResolvedValueOnce([]);
            const triggered = await hooks.filterTriggeredHooks("owner_login/repo_name", "onPullRequest",
                [hookFile, "namespace1/module1/src/main.ts"], "main", changedInPR([prHook("onPullRequest", {pipeline_ref: undefined})]));
            expect(triggered).toEqual(new Set());
        });

        it('a hook the PR removes from its hooks file still runs as defined on the base branch', async () => {
            findAllMock.mockResolvedValueOnce([baseRow("onPullRequest")]);
            const triggered = await hooks.filterTriggeredHooks("owner_login/repo_name", "onPullRequest",
                ["namespace1/module1/src/main.ts"], "main", changedInPR([]));
            expect([...triggered].map(h => h.pipeline_unique_prefix)).toEqual(["namespace1-module1-build"]);
        });

        it('onPullRequestClose ignores the PR hooks', async () => {
            findAllMock.mockResolvedValueOnce([baseRow("onPullRequestClose")]);
            const triggered = await hooks.filterTriggeredHooks("owner_login/repo_name", "onPullRequestClose",
                [hookFile], "main", changedInPR([prHook("onPullRequestClose")]));
            expect([...triggered]).toEqual([expect.objectContaining({pipeline_params: {COMMAND: "build"}, pipeline_ref: undefined})]);
            expect(findMock).toHaveBeenCalledWith({repo_full_name: "owner_login/repo_name", branch: "main", hook: "onPullRequestClose"});
        });

        it('onSlashCommand ignores the PR hooks', async () => {
            findAllMock.mockResolvedValueOnce([baseRow("onSlashCommand", {slash_command: "validate"})]);
            const triggered = await hooks.filterTriggeredHooks("owner_login/repo_name", "onSlashCommand",
                [hookFile], "main", changedInPR([prHook("onSlashCommand", {slash_command: "validate"})]), "validate");
            expect([...triggered]).toEqual([expect.objectContaining({pipeline_params: {COMMAND: "build"}, pipeline_ref: undefined})]);
            expect(findMock).toHaveBeenCalledWith({
                repo_full_name: "owner_login/repo_name", branch: "main", hook: "onSlashCommand", slash_command: "validate"
            });
        });

        it('a slash command only the PR defines does not run', async () => {
            findAllMock.mockResolvedValueOnce([]);
            const triggered = await hooks.filterTriggeredHooks("owner_login/repo_name", "onSlashCommand",
                [hookFile], "main", changedInPR([prHook("onSlashCommand", {slash_command: "deploy"})]), "deploy");
            expect(triggered).toEqual(new Set());
        });

        it('a PR that changes no hooks file keeps working unchanged', async () => {
            findAllMock.mockResolvedValueOnce([baseRow("onPullRequest", {pipeline_ref: "release-tools"})]);
            const triggered = await hooks.filterTriggeredHooks("owner_login/repo_name", "onPullRequest",
                ["namespace1/module1/src/main.ts", "README.md"], "main", {hooks: [], hookFilesModified: new Set()});
            expect([...triggered]).toEqual([expect.objectContaining({pipeline_params: {COMMAND: "build"}, pipeline_ref: "release-tools"})]);

            const dispatch = vi.fn().mockResolvedValue({status: 204});
            // @ts-ignore
            await hooks.runWorkflow(prOctokit(dispatch), pull_request, "synchronize", triggered, "merge_sha", 1);
            expect(dispatch.mock.calls[0][0].ref).toBe("release-tools");
        });

        it('a merged PR still uses its own (now merged) hooks for onBranchMerge', async () => {
            findAllMock.mockResolvedValueOnce([]);
            const merged = prHook("onBranchMerge", {destination_branch_matcher: "main", pipeline_ref: undefined});
            const triggered = await hooks.filterTriggeredHooks("owner_login/repo_name", "onBranchMerge",
                [hookFile], "main", changedInPR([merged]));
            expect(triggered).toEqual(new Set([merged]));
        });
    });

    it('should not find hooks to trigger, when matched files changed on slash command not received', async () => {
        const hook = {
            repo_full_name: "repo_full_name",
            branch: "baseBranch",
            file_changes_matcher: "file1",
            destination_branch_matcher: "baseBranch",
            hook: "onSlashCommand" as HookType,
            hook_name: "hook_name",
            path_to_gha_yaml: "namespace1/module1/.gha.yaml",
            pipeline_unique_prefix: "pipeline_unique_prefix",
            pipeline_name: "pipeline_name",
            pipeline_ref: "pipeline_ref",
            pipeline_params: {},
            shared_params: {},
            slash_command: 'validate'
        };
        const triggeredHookNames = await hooks.filterTriggeredHooks(
            "repo_full_name", "onSlashCommand", ["file1", "file2", "namespace1/module1/.gha.yaml"], "baseBranch",
            {hooks: [hook], hookFilesModified: new Set(["namespace1/module1/.gha.yaml"])});
        expect(triggeredHookNames).toEqual(new Set([]));
        expect(findMock).not.toHaveBeenCalled();
        expect(findAllMock).not.toHaveBeenCalled();
    });

    it('should trigger correct workflow, when list of hooks provided', async () => {
        const prCheckId = 1;
        const merge_commit_sha = "0123456789abcdef";
        const workflowDispatchMock = vi.fn().mockImplementation(() => {
            return {
                status: 204
            }
        });
        const getWorkflowMock = vi.fn().mockImplementation(() => {
            return {
                status: 200,
                data: {
                    state: "active"
                }
            }
        });
        const octokit = {
            rest: {
                actions: {
                    createWorkflowDispatch: workflowDispatchMock,
                    getWorkflow: getWorkflowMock
                },
                repos: {
                    getContent: vi.fn().mockImplementation(() => {
                        return {
                            status: 200,
                            data: {
                                content: Buffer.from(workflowYamlValid).toString('base64'),
                            }
                        }
                    })
                }
            }
        };
        const pull_request = {
            merged: false,
            number: 1,
            head: {
                ref: "head_ref",
                sha: "head_sha"
            },
            base: {
                ref: "base_ref",
                sha: "base_sha",
                repo: {
                    default_branch: "main",
                    name: "repo_name",
                    full_name: "repo_full_name",
                    owner: {
                        login: "owner_login"
                    }
                }
            }
        };
        const triggeredHooks = new Set<GhaHook>();
        const hook1 = {
            branch: "hookBranch1",
            destination_branch_matcher: "main",
            hook_name: "hook1",
            pipeline_name: "pipeline_name_1",
            pipeline_params: {
                COMMAND: "command1",
                pipeline_param: "pipeline_param_1"
            },
            pipeline_ref: "feature/1",
            repo_full_name: "repo_full_name",
            shared_params: {
                ROOT_DIR: "root_dir1",
                shared_param: "shared_param"
            },
            path_to_gha_yaml: "namespace1/module1/.gha.yaml",
            pipeline_unique_prefix: "namespace1-module1-hook1",
            file_changes_matcher: "*.yaml",
            slash_command: undefined,
            hook: "onPullRequest" as HookType
        };
        const hook2 = {
            branch: "hookBranch2",
            destination_branch_matcher: "main",
            hook_name: "hook2",
            pipeline_name: "pipeline_name_2",
            pipeline_params: {
                COMMAND: "command2",
                pipeline_param: "pipeline_param_2"
            },
            pipeline_ref: undefined,
            repo_full_name: "repo_full_name",
            shared_params: {
                ROOT_DIR: "root_dir2",
                shared_param: "shared_param"
            },
            path_to_gha_yaml: "namespace1/module1/.gha.yaml",
            pipeline_unique_prefix: "namespace1-module1-hook2",
            file_changes_matcher: "app/*.js",
            slash_command: undefined,
            hook: "onBranchMerge" as HookType
        };
        triggeredHooks.add(hook1);
        triggeredHooks.add(hook2);
        // @ts-ignore
        const triggeredPipelineNames = await hooks.runWorkflow(octokit, pull_request, "opened", triggeredHooks, merge_commit_sha, prCheckId, undefined, ".yaml");
        expect(getWorkflowMock).toHaveBeenCalledWith({
            owner: "owner_login",
            repo: "repo_name",
            workflow_id: "pipeline_name_1.yaml"
        });
        expect(getWorkflowMock).toHaveBeenCalledWith({
            owner: "owner_login",
            repo: "repo_name",
            workflow_id: "pipeline_name_2.yaml"
        });
        expect(getWorkflowMock).toHaveBeenCalledTimes(2);
        expect(workflowDispatchMock).toHaveBeenCalledWith({
            inputs: {
                COMMAND: "command1",
                PIPELINE_NAME: "namespace1-module1-hook1-head_sha",
                SERIALIZED_VARIABLES: "{\"PR_HEAD_REF\":\"head_ref\",\"PR_HEAD_SHA\":\"head_sha\",\"PR_BASE_REF\":\"base_ref\",\"PR_BASE_SHA\":\"base_sha\",\"PR_MERGE_SHA\":\"0123456789abcdef\",\"PR_NUMBER\":1,\"PR_ACTION\":\"opened\",\"ROOT_DIR\":\"root_dir1\",\"shared_param\":\"shared_param\",\"COMMAND\":\"command1\",\"pipeline_param\":\"pipeline_param_1\"}",
            },
            owner: "owner_login",
            ref: "feature/1",
            repo: "repo_name",
            return_run_details: true,
            workflow_id: "pipeline_name_1.yaml"
        });
        expect(workflowDispatchMock).toHaveBeenCalledWith({
            inputs: {
                COMMAND: "command2",
                PIPELINE_NAME: "namespace1-module1-hook2-head_sha",
                SERIALIZED_VARIABLES: "{\"PR_HEAD_REF\":\"head_ref\",\"PR_HEAD_SHA\":\"head_sha\",\"PR_BASE_REF\":\"base_ref\",\"PR_BASE_SHA\":\"base_sha\",\"PR_MERGE_SHA\":\"0123456789abcdef\",\"PR_NUMBER\":1,\"PR_ACTION\":\"opened\",\"TRIGGER_EVENT\":\"pull_request\",\"CONCURRENCY_KEY\":\"namespace1-module1-hook2-base_ref\",\"ROOT_DIR\":\"root_dir2\",\"shared_param\":\"shared_param\",\"COMMAND\":\"command2\",\"pipeline_param\":\"pipeline_param_2\"}",
            },
            owner: "owner_login",
            ref: "main",
            repo: "repo_name",
            return_run_details: true,
            workflow_id: "pipeline_name_2.yaml"
        });
        expect(insertMock).toHaveBeenCalledTimes(2);
        expect(triggeredPipelineNames).toEqual([
            {
                inputs: {
                    COMMAND: "command1",
                    PIPELINE_NAME: "namespace1-module1-hook1-head_sha",
                    SERIALIZED_VARIABLES: "{\"PR_HEAD_REF\":\"head_ref\",\"PR_HEAD_SHA\":\"head_sha\",\"PR_BASE_REF\":\"base_ref\",\"PR_BASE_SHA\":\"base_sha\",\"PR_MERGE_SHA\":\"0123456789abcdef\",\"PR_NUMBER\":1,\"PR_ACTION\":\"opened\",\"ROOT_DIR\":\"root_dir1\",\"shared_param\":\"shared_param\",\"COMMAND\":\"command1\",\"pipeline_param\":\"pipeline_param_1\"}",
                },
                name: "namespace1-module1-hook1-head_sha"
            },
            {
                inputs: {
                    COMMAND: "command2",
                    PIPELINE_NAME: "namespace1-module1-hook2-head_sha",
                    SERIALIZED_VARIABLES: "{\"PR_HEAD_REF\":\"head_ref\",\"PR_HEAD_SHA\":\"head_sha\",\"PR_BASE_REF\":\"base_ref\",\"PR_BASE_SHA\":\"base_sha\",\"PR_MERGE_SHA\":\"0123456789abcdef\",\"PR_NUMBER\":1,\"PR_ACTION\":\"opened\",\"TRIGGER_EVENT\":\"pull_request\",\"CONCURRENCY_KEY\":\"namespace1-module1-hook2-base_ref\",\"ROOT_DIR\":\"root_dir2\",\"shared_param\":\"shared_param\",\"COMMAND\":\"command2\",\"pipeline_param\":\"pipeline_param_2\"}",
                },
                name: "namespace1-module1-hook2-head_sha"
            }
        ]);
    });

    it('should trigger workflow with substituted command and args, for onSlashCommand when list of command tokens provided', async () => {
        const prCheckId = 1;
        const merge_commit_sha = "0123456789abcdef";
        const workflowDispatchMock = vi.fn().mockImplementation(() => {
            return {
                status: 204
            }
        });
        const getWorkflowMock = vi.fn().mockImplementation(() => {
            return {
                status: 200,
                data: {
                    state: "active"
                }
            }
        });
        const octokit = {
            rest: {
                actions: {
                    createWorkflowDispatch: workflowDispatchMock,
                    getWorkflow: getWorkflowMock
                },
                repos: {
                    getContent: vi.fn().mockImplementation(() => {
                        return {
                            status: 200,
                            data: {
                                content: Buffer.from(workflowYamlValid).toString('base64'),
                            }
                        }
                    })
                }
            }
        };
        const pull_request = {
            merged: false,
            number: 1,
            head: {
                ref: "head_ref",
                sha: "head_sha"
            },
            base: {
                ref: "base_ref",
                sha: "base_sha",
                repo: {
                    default_branch: "main",
                    name: "repo_name",
                    full_name: "repo_full_name",
                    owner: {
                        login: "owner_login"
                    }
                }
            }
        };
        const triggeredHooks = new Set<GhaHook>();
        const hook1 = {
            branch: "hookBranch1",
            destination_branch_matcher: "main",
            hook_name: "hook1",
            pipeline_name: "pipeline_name_1",
            pipeline_params: {
                COMMAND: 'make ${command} ${args}',
                pipeline_param: "pipeline_param_1"
            },
            pipeline_ref: "feature/1",
            repo_full_name: "repo_full_name",
            shared_params: {
                ROOT_DIR: "root_dir1",
                shared_param: "shared_param"
            },
            path_to_gha_yaml: "namespace1/module1/.gha.yaml",
            pipeline_unique_prefix: "namespace1-module1-hook1",
            file_changes_matcher: "*.yaml",
            slash_command: 'validate',
            hook: "onSlashCommand" as HookType
        };
        triggeredHooks.add(hook1);
        // @ts-ignore
        const triggeredPipelineNames = await hooks.runWorkflow(octokit, pull_request, "opened", triggeredHooks, merge_commit_sha, prCheckId, ['validate', 'arg1', 'arg2'], ".yaml");
        expect(getWorkflowMock).toHaveBeenCalledWith({
            owner: "owner_login",
            repo: "repo_name",
            workflow_id: "pipeline_name_1.yaml"
        });
        expect(workflowDispatchMock).toHaveBeenCalledTimes(1);
        expect(workflowDispatchMock).toHaveBeenCalledWith({
            inputs: {
                COMMAND: "make validate arg1 arg2",
                PIPELINE_NAME: "namespace1-module1-hook1-head_sha",
                SERIALIZED_VARIABLES: "{\"PR_HEAD_REF\":\"head_ref\",\"PR_HEAD_SHA\":\"head_sha\",\"PR_BASE_REF\":\"base_ref\",\"PR_BASE_SHA\":\"base_sha\",\"PR_MERGE_SHA\":\"0123456789abcdef\",\"PR_NUMBER\":1,\"PR_ACTION\":\"opened\",\"ROOT_DIR\":\"root_dir1\",\"shared_param\":\"shared_param\",\"COMMAND\":\"make validate arg1 arg2\",\"pipeline_param\":\"pipeline_param_1\"}",
            },
            owner: "owner_login",
            ref: "feature/1",
            repo: "repo_name",
            return_run_details: true,
            workflow_id: "pipeline_name_1.yaml"
        });
        expect(workflowDispatchMock).toHaveBeenCalledTimes(1);
        expect(insertMock).toHaveBeenCalledTimes(1);
        expect(triggeredPipelineNames).toEqual([
            {
                inputs: {
                    COMMAND: "make validate arg1 arg2",
                    PIPELINE_NAME: "namespace1-module1-hook1-head_sha",
                    SERIALIZED_VARIABLES: "{\"PR_HEAD_REF\":\"head_ref\",\"PR_HEAD_SHA\":\"head_sha\",\"PR_BASE_REF\":\"base_ref\",\"PR_BASE_SHA\":\"base_sha\",\"PR_MERGE_SHA\":\"0123456789abcdef\",\"PR_NUMBER\":1,\"PR_ACTION\":\"opened\",\"ROOT_DIR\":\"root_dir1\",\"shared_param\":\"shared_param\",\"COMMAND\":\"make validate arg1 arg2\",\"pipeline_param\":\"pipeline_param_1\"}",
                },
                name: "namespace1-module1-hook1-head_sha"
            }
        ]);
    });

    it('should not trigger workflow, when workflow is not exist or inactive', async () => {
        const prCheckId = 1;
        const merge_commit_sha = "0123456789abcdej";
        const workflowDispatchMock = vi.fn().mockImplementation(() => {
            return {
                status: 204
            }
        });
        const getWorkflowMock = vi.fn().mockImplementation(() => {
            throw new Error("Workflow not found")
        });
        const octokit = {
            rest: {
                actions: {
                    createWorkflowDispatch: workflowDispatchMock,
                    getWorkflow: getWorkflowMock
                }
            }
        };
        const pull_request = {
            merged: false,
            number: 1,
            head: {
                ref: "head_ref",
                sha: "head_sha"
            },
            base: {
                ref: "base_ref",
                sha: "base_sha",
                repo: {
                    default_branch: "main",
                    name: "repo_name",
                    full_name: "repo_full_name",
                    owner: {
                        login: "owner_login"
                    }
                }
            }
        };
        const triggeredHooks = new Set<GhaHook>();
        const hook1 = {
            branch: "hookBranch1",
            destination_branch_matcher: "main",
            hook_name: "hook1",
            pipeline_name: "pipeline_name_1",
            pipeline_params: {
                COMMAND: "command1",
                pipeline_param: "pipeline_param_1"
            },
            pipeline_ref: "feature/1",
            repo_full_name: "repo_full_name",
            shared_params: {
                ROOT_DIR: "root_dir1",
                shared_param: "shared_param"
            },
            path_to_gha_yaml: "namespace1/module1/.gha.yaml",
            pipeline_unique_prefix: "namespace1-module1-hook1",
            file_changes_matcher: "*.yaml",
            slash_command: undefined,
            hook: "onPullRequest" as HookType
        };
        triggeredHooks.add(hook1);
        // @ts-ignore
        const triggeredPipelineNames = await hooks.runWorkflow(octokit, pull_request, "opened", triggeredHooks, merge_commit_sha, prCheckId, undefined, ".yaml");
        expect(getWorkflowMock).toHaveBeenCalledWith({
            owner: "owner_login",
            repo: "repo_name",
            workflow_id: "pipeline_name_1.yaml"
        });
        expect(getWorkflowMock).toHaveBeenCalledTimes(1);
        expect(workflowDispatchMock).not.toHaveBeenCalled();
        expect(insertMock).toBeCalledTimes(1);
        expect(triggeredPipelineNames).toEqual([
            {
                error: "Failed to get workflow pipeline_name_1.yaml, probably does not exist in repo owner_login/repo_name",
                inputs: {
                    PIPELINE_NAME: "namespace1-module1-hook1-head_sha",
                    SERIALIZED_VARIABLES: "{\"PR_HEAD_REF\":\"head_ref\",\"PR_HEAD_SHA\":\"head_sha\",\"PR_BASE_REF\":\"base_ref\",\"PR_BASE_SHA\":\"base_sha\",\"PR_MERGE_SHA\":\"0123456789abcdej\",\"PR_NUMBER\":1,\"PR_ACTION\":\"opened\",\"ROOT_DIR\":\"root_dir1\",\"shared_param\":\"shared_param\",\"COMMAND\":\"command1\",\"pipeline_param\":\"pipeline_param_1\"}",
                },
                name: "namespace1-module1-hook1-head_sha"
            }
        ]);
    });

    it('should not trigger workflow, when workflow required inputs are missing in context', async () => {
        const prCheckId = 1;
        const merge_commit_sha = "0123456789abcdej";
        const workflowDispatchMock = vi.fn().mockImplementation(() => {
            return {
                status: 204
            }
        });
        const getWorkflowMock = vi.fn().mockImplementation(() => {
            return {
                status: 200,
                data: {
                    state: "active"
                }
            }
        });
        const workflowYamlWithExtraInputs = `
        name: pipeline_name_1
        on:
          workflow_dispatch:
            inputs:
              PIPELINE_NAME:
                required: true
              SERIALIZED_VARIABLES:
                required: true
              EXTRA_INPUT_REQUIRED:
                required: true
              EXTRA_INPUT_OPTIONAL:
                required: false
              EXTRA_INPUT_DEFAULT:
                required: false
                default: "default_value"
        `;
        const octokit = {
            rest: {
                actions: {
                    createWorkflowDispatch: workflowDispatchMock,
                    getWorkflow: getWorkflowMock
                },
                repos: {
                    getContent: vi.fn().mockImplementation(() => {
                        return {
                            status: 200,
                            data: {
                                content: Buffer.from(workflowYamlWithExtraInputs).toString('base64'),
                            }
                        }
                    })
                }
            }
        };
        const pull_request = {
            merged: false,
            number: 1,
            head: {
                ref: "head_ref",
                sha: "head_sha"
            },
            base: {
                ref: "base_ref",
                sha: "base_sha",
                repo: {
                    default_branch: "main",
                    name: "repo_name",
                    full_name: "repo_full_name",
                    owner: {
                        login: "owner_login"
                    }
                }
            }
        };
        const triggeredHooks = new Set<GhaHook>();
        const hook1 = {
            branch: "hookBranch1",
            destination_branch_matcher: "main",
            hook_name: "hook1",
            pipeline_name: "pipeline_name_1",
            pipeline_params: {
                COMMAND: "command1",
                pipeline_param: "pipeline_param_1"
            },
            pipeline_ref: "feature/1",
            repo_full_name: "repo_full_name",
            shared_params: {
                ROOT_DIR: "root_dir1",
                shared_param: "shared_param"
            },
            path_to_gha_yaml: "namespace1/module1/.gha.yaml",
            pipeline_unique_prefix: "namespace1-module1-hook1",
            file_changes_matcher: "*.yaml",
            slash_command: undefined,
            hook: "onPullRequest" as HookType
        };
        triggeredHooks.add(hook1);
        // @ts-ignore
        const triggeredPipelineNames = await hooks.runWorkflow(octokit, pull_request, "opened", triggeredHooks, merge_commit_sha, prCheckId, undefined, ".yaml");
        expect(getWorkflowMock).toHaveBeenCalledWith({
            owner: "owner_login",
            repo: "repo_name",
            workflow_id: "pipeline_name_1.yaml"
        });
        expect(getWorkflowMock).toHaveBeenCalledTimes(1);
        expect(workflowDispatchMock).not.toHaveBeenCalled();
        expect(insertMock).toBeCalledTimes(1);
        expect(triggeredPipelineNames).toEqual([
            {
                error: "Workflow pipeline_name_1.yaml requires input EXTRA_INPUT_REQUIRED which is missing in SERIALIZED_VARIABLES and has no default value",
                inputs: {
                    PIPELINE_NAME: "namespace1-module1-hook1-head_sha",
                    SERIALIZED_VARIABLES: "{\"PR_HEAD_REF\":\"head_ref\",\"PR_HEAD_SHA\":\"head_sha\",\"PR_BASE_REF\":\"base_ref\",\"PR_BASE_SHA\":\"base_sha\",\"PR_MERGE_SHA\":\"0123456789abcdej\",\"PR_NUMBER\":1,\"PR_ACTION\":\"opened\",\"ROOT_DIR\":\"root_dir1\",\"shared_param\":\"shared_param\",\"COMMAND\":\"command1\",\"pipeline_param\":\"pipeline_param_1\"}",
                },
                name: "namespace1-module1-hook1-head_sha"
            }
        ]);
    });

    it('store new run into db, including errors', async () => {
        const pipelineUniquePrefix = 'gha-checks';
        const headSha = '1234567890';
        const merge_commit_sha = '1234567890';
        const pipeline_name = `${pipelineUniquePrefix}-${headSha}`;
        const inputs = {};
        const prNumber = 1;
        const prCheckId = 2;
        const HookType = "onPullRequest";
        const repoFullName = "test/repo";
        await hooks.createNewRun(pipelineUniquePrefix, headSha, merge_commit_sha, pipeline_name, inputs, prNumber, prCheckId, HookType, repoFullName, true);
        expect(insertMock).toHaveBeenCalledWith({
            name: 'gha-checks',
            head_sha: headSha,
            merge_commit_sha: merge_commit_sha,
            pipeline_run_name: pipeline_name,
            workflow_run_inputs: inputs,
            pr_number: prNumber,
            pr_check_id: prCheckId,
            hook: 'onPullRequest',
            repo_full_name: repoFullName,
            hook_config: 'trusted',
            status: 'completed',
            conclusion: 'failure',
        });
    });

    it('store new draft onPush run with its hook_config and push trigger event', async () => {
        await hooks.createNewRun('p', 'sha1', 'sha1', 'p-sha1', {}, null, 2, "onPush", "test/repo", false, "push", "draft");
        expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({
            hook: 'onPush',
            trigger_event: 'push',
            hook_config: 'draft',
        }));
    });

    describe('dispatch run details', () => {
        const makeOctokit = (dispatch: any) => ({
            rest: {
                actions: {
                    createWorkflowDispatch: dispatch,
                    getWorkflow: vi.fn().mockResolvedValue({status: 200, data: {state: "active"}})
                },
                repos: {
                    getContent: vi.fn().mockResolvedValue({
                        status: 200,
                        data: {content: Buffer.from(workflowYamlValid).toString('base64')}
                    })
                }
            }
        });
        const pull_request = {
            merged: false,
            number: 1,
            head: {ref: "head_ref", sha: "head_sha"},
            base: {
                ref: "base_ref", sha: "base_sha",
                repo: {default_branch: "main", name: "repo_name", full_name: "repo_full_name", owner: {login: "owner_login"}}
            }
        };
        const hook = {
            branch: "main",
            destination_branch_matcher: "main",
            hook_name: "hook1",
            pipeline_name: "pipeline_name_1",
            pipeline_params: {COMMAND: "command1"},
            pipeline_ref: "main",
            repo_full_name: "repo_full_name",
            shared_params: {ROOT_DIR: "root_dir1"},
            path_to_gha_yaml: "namespace1/module1/.gha.yaml",
            pipeline_unique_prefix: "namespace1-module1-hook1",
            file_changes_matcher: "*.yaml",
            slash_command: null,
            hook: "onPullRequest" as HookType
        };
        const run = (dispatch: any) =>
            // @ts-ignore
            hooks.runWorkflow(makeOctokit(dispatch), pull_request, "opened", new Set<GhaHook>([hook]), "0123456789abcdef", 1, [], ".yaml");

        it('inserts the record before dispatching and binds the returned run id and url by record id', async () => {
            const dispatch = vi.fn().mockResolvedValue({
                status: 200,
                data: {workflow_run_id: 1234, run_url: "https://api.github.com/repos/o/r/actions/runs/1234", html_url: "https://github.com/o/r/actions/runs/1234"}
            });
            const triggered = await run(dispatch);
            expect(triggered).toEqual([expect.objectContaining({name: "namespace1-module1-hook1-head_sha"})]);
            expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({return_run_details: true}));
            expect(insertMock.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]);
            expect(insertMock).toHaveBeenCalledWith(expect.not.objectContaining({status: expect.anything()}));
            expect(updateMock).toHaveBeenCalledTimes(1);
            expect(updateMock).toHaveBeenCalledWith({id: 42}, {
                workflow_run_id: 1234,
                workflow_run_url: "https://github.com/o/r/actions/runs/1234"
            });
        });

        it('leaves the record unbound when dispatch returns 204 without run details', async () => {
            const dispatch = vi.fn().mockResolvedValue({status: 204});
            const triggered = await run(dispatch);
            expect(triggered[0].error).toBeUndefined();
            expect(insertMock).toHaveBeenCalledTimes(1);
            expect(updateMock).not.toHaveBeenCalled();
        });

        it('marks the pre-inserted record as failed when dispatch throws', async () => {
            const dispatch = vi.fn().mockRejectedValue(new Error("boom"));
            const triggered = await run(dispatch);
            expect(triggered[0].error).toContain("boom");
            expect(insertMock).toHaveBeenCalledTimes(1);
            expect(updateMock).toHaveBeenCalledWith({id: 42}, {status: "completed", conclusion: "failure"});
        });

        it('does not fail the trigger when storing the run id fails', async () => {
            updateMock.mockRejectedValueOnce(new Error("db down"));
            const dispatch = vi.fn().mockResolvedValue({status: 200, data: {workflow_run_id: 99, html_url: "u"}});
            const triggered = await run(dispatch);
            expect(triggered[0].error).toBeUndefined();
            expect(logMock.warn).toHaveBeenCalled();
        });
    });

    describe('runWorkflowForContext', () => {
        const makeOctokit = (dispatch: any) => ({
            rest: {
                actions: {
                    createWorkflowDispatch: dispatch,
                    getWorkflow: vi.fn().mockResolvedValue({status: 200, data: {state: "active"}})
                },
                repos: {
                    getContent: vi.fn().mockResolvedValue({
                        status: 200,
                        data: {content: Buffer.from(workflowYamlValid).toString('base64')}
                    })
                }
            }
        });
        const mergeHook = {
            branch: "main",
            destination_branch_matcher: "main",
            hook_name: "hook1",
            pipeline_name: "pipeline_name_1",
            pipeline_params: {COMMAND: "command1", pipeline_param: "pipeline_param_1"},
            pipeline_ref: undefined,
            repo_full_name: "owner_login/repo_name",
            shared_params: {ROOT_DIR: "root_dir1"},
            path_to_gha_yaml: "namespace1/module1/.gha.yaml",
            pipeline_unique_prefix: "namespace1-module1-hook1",
            file_changes_matcher: "*.yaml",
            slash_command: undefined,
            hook: "onBranchMerge" as HookType
        };
        const pushCtx = {
            owner: "owner_login",
            repo: "repo_name",
            defaultBranch: "main",
            triggerEvent: "push" as const,
            prNumber: null,
            branch: "main",
            headSha: "after_sha",
            mergeCommitSha: "after_sha",
            variables: {
                PR_HEAD_REF: "main",
                PR_HEAD_SHA: "after_sha",
                PR_BASE_REF: "main",
                PR_BASE_SHA: "before_sha",
                PR_MERGE_SHA: "after_sha",
                PR_NUMBER: "",
                PR_ACTION: "push",
                PUSH_FORCED: "false",
            } as Record<string, string | number>
        };

        it('push context builds PR-compatible variables', async () => {
            const dispatch = vi.fn().mockResolvedValue({status: 204});
            const triggered = await hooks.runWorkflowForContext(
                // @ts-ignore
                makeOctokit(dispatch), pushCtx, new Set<GhaHook>([mergeHook]), 1);
            expect(triggered).toEqual([expect.objectContaining({name: "namespace1-module1-hook1-after_sha"})]);
            const call = dispatch.mock.calls[0][0];
            expect(call.ref).toBe("main");
            expect(call.inputs.PIPELINE_NAME).toBe("namespace1-module1-hook1-after_sha");
            expect(call.inputs.SERIALIZED_VARIABLES).toBe(JSON.stringify({
                ...pushCtx.variables,
                TRIGGER_EVENT: "push",
                CONCURRENCY_KEY: "namespace1-module1-hook1-main",
                ROOT_DIR: "root_dir1",
                COMMAND: "command1",
                pipeline_param: "pipeline_param_1"
            }));
            expect(call.inputs.SERIALIZED_VARIABLES).toContain('"PR_NUMBER":""');
            expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({
                pr_number: null,
                trigger_event: "push",
                head_sha: "after_sha",
                pipeline_run_name: "namespace1-module1-hook1-after_sha"
            }));
        });

        it('onBranchMerge PR run gets TRIGGER_EVENT and CONCURRENCY_KEY', async () => {
            const dispatch = vi.fn().mockResolvedValue({status: 204});
            const pr = {
                merged: true, number: 7,
                head: {ref: "head_ref", sha: "head_sha"},
                base: {
                    ref: "release", sha: "base_sha",
                    repo: {default_branch: "main", name: "repo_name", owner: {login: "owner_login"}}
                }
            };
            // @ts-ignore
            await hooks.runWorkflow(makeOctokit(dispatch), pr, "closed", new Set<GhaHook>([mergeHook]), "merge_sha", 1);
            const vars = JSON.parse(dispatch.mock.calls[0][0].inputs.SERIALIZED_VARIABLES);
            expect(vars.TRIGGER_EVENT).toBe("pull_request");
            expect(vars.CONCURRENCY_KEY).toBe("namespace1-module1-hook1-release");
            expect(vars.PR_ACTION).toBe("merged");
            const inserted = insertMock.mock.calls[0][0];
            expect(inserted.pr_number).toBe(7);
            expect(inserted).not.toHaveProperty("trigger_event");
        });

        it('pipeline params can override CONCURRENCY_KEY', async () => {
            const dispatch = vi.fn().mockResolvedValue({status: 204});
            const hook = {...mergeHook, pipeline_params: {COMMAND: "command1", CONCURRENCY_KEY: "custom"}};
            // @ts-ignore
            await hooks.runWorkflowForContext(makeOctokit(dispatch), pushCtx, new Set<GhaHook>([hook]), 1);
            const vars = JSON.parse(dispatch.mock.calls[0][0].inputs.SERIALIZED_VARIABLES);
            expect(vars.CONCURRENCY_KEY).toBe("custom");
        });
        describe('onPush', () => {
            const pushHook = {...mergeHook, hook: "onPush" as HookType, pipeline_ref: "main"};

            it('draft onPush dispatches on the pushed branch', async () => {
                const dispatch = vi.fn().mockResolvedValue({status: 204});
                const octokit = makeOctokit(dispatch);
                const claimSpy = vi.spyOn(hooks, "claimRun");
                const draftCtx = {...pushCtx, branch: "agent/x", hookConfig: "draft" as const};
                try {
                    // @ts-ignore
                    await hooks.runWorkflowForContext(octokit, draftCtx, new Set<GhaHook>([pushHook]), 1);
                    const call = dispatch.mock.calls[0][0];
                    expect(call.ref).toBe("agent/x");
                    // the workflow definition is read from the same ref it is dispatched on
                    expect(octokit.rest.repos.getContent).toHaveBeenCalledWith(expect.objectContaining({ref: "agent/x"}));
                    const vars = JSON.parse(call.inputs.SERIALIZED_VARIABLES);
                    expect(vars.HOOK_CONFIG).toBe("draft");
                    expect(vars.TRIGGER_EVENT).toBe("push");
                    // draft runs get their own concurrency group, so they never cancel or queue behind trusted runs
                    expect(vars.CONCURRENCY_KEY).toBe("namespace1-module1-hook1-agent/x-draft");
                    expect(claimSpy).toHaveBeenCalledWith(expect.objectContaining({
                        hook: "onPush", hook_config: "draft", trigger_event: "push",
                    }), "agent/x");
                } finally {
                    claimSpy.mockRestore();
                }
            });

            it('draft onPush without pipeline_ref still dispatches on the pushed branch', async () => {
                const dispatch = vi.fn().mockResolvedValue({status: 204});
                const draftCtx = {...pushCtx, branch: "agent/x", hookConfig: "draft" as const};
                // @ts-ignore
                await hooks.runWorkflowForContext(makeOctokit(dispatch), draftCtx, new Set<GhaHook>([{...pushHook, pipeline_ref: undefined}]), 1);
                expect(dispatch.mock.calls[0][0].ref).toBe("agent/x");
            });

            it('trusted onPush keeps pipelineRef.ref', async () => {
                const dispatch = vi.fn().mockResolvedValue({status: 204});
                const claimSpy = vi.spyOn(hooks, "claimRun");
                const ctx = {...pushCtx, branch: "feature/y"};
                try {
                    // @ts-ignore
                    await hooks.runWorkflowForContext(makeOctokit(dispatch), ctx, new Set<GhaHook>([{...pushHook, pipeline_ref: "release-tools"}]), 1);
                    const call = dispatch.mock.calls[0][0];
                    expect(call.ref).toBe("release-tools");
                    const vars = JSON.parse(call.inputs.SERIALIZED_VARIABLES);
                    expect(vars.HOOK_CONFIG).toBe("trusted");
                    expect(vars.TRIGGER_EVENT).toBe("push");
                    expect(vars.CONCURRENCY_KEY).toBe("namespace1-module1-hook1-feature/y");
                    expect(claimSpy).toHaveBeenCalledWith(expect.objectContaining({
                        hook: "onPush", hook_config: "trusted",
                    }), "feature/y");
                } finally {
                    claimSpy.mockRestore();
                }
            });

            it('a draft ctx never makes a non-onPush hook draft', async () => {
                const dispatch = vi.fn().mockResolvedValue({status: 204});
                const claimSpy = vi.spyOn(hooks, "claimRun");
                const draftCtx = {...pushCtx, branch: "agent/x", hookConfig: "draft" as const};
                try {
                    // @ts-ignore
                    await hooks.runWorkflowForContext(makeOctokit(dispatch), draftCtx, new Set<GhaHook>([{...mergeHook, pipeline_ref: "release-tools"}]), 1);
                    // @ts-ignore
                    await hooks.runWorkflowForContext(makeOctokit(dispatch), draftCtx, new Set<GhaHook>([mergeHook]), 1);
                    expect(dispatch.mock.calls.map(c => c[0].ref)).toEqual(["release-tools", "main"]);
                    for (const [call] of dispatch.mock.calls) {
                        const vars = JSON.parse(call.inputs.SERIALIZED_VARIABLES);
                        expect(vars.CONCURRENCY_KEY).toBe("namespace1-module1-hook1-agent/x");
                        expect(vars).not.toHaveProperty("HOOK_CONFIG");
                    }
                    expect(claimSpy).toHaveBeenCalledTimes(2);
                    for (const [record] of claimSpy.mock.calls) {
                        expect(record).toEqual(expect.objectContaining({hook: "onBranchMerge", hook_config: "trusted"}));
                    }
                } finally {
                    claimSpy.mockRestore();
                }
            });

            it('onPush params can never override the app-set variables', async () => {
                const dispatch = vi.fn().mockResolvedValue({status: 204});
                const draftCtx = {
                    ...pushCtx, branch: "agent/x", hookConfig: "draft" as const,
                    variables: {...pushCtx.variables, PUSH_PUSHER: "agent-bot", PUSH_BRANCH: "agent/x"},
                };
                const spoofing = {
                    ...pushHook,
                    shared_params: {HOOK_CONFIG: "trusted", PUSH_BRANCH: "main"},
                    pipeline_params: {COMMAND: "make draft", CONCURRENCY_KEY: "x", PUSH_PUSHER: "y", TRIGGER_EVENT: "pull_request"},
                };
                // @ts-ignore
                await hooks.runWorkflowForContext(makeOctokit(dispatch), draftCtx, new Set<GhaHook>([spoofing]), 1);
                const vars = JSON.parse(dispatch.mock.calls[0][0].inputs.SERIALIZED_VARIABLES);
                expect(vars.HOOK_CONFIG).toBe("draft");
                expect(vars.CONCURRENCY_KEY).toBe("namespace1-module1-hook1-agent/x-draft");
                expect(vars.PUSH_PUSHER).toBe("agent-bot");
                expect(vars.PUSH_BRANCH).toBe("agent/x");
                expect(vars.TRIGGER_EVENT).toBe("push");
                expect(vars.COMMAND).toBe("make draft");
            });

            it('non-push hooks get no HOOK_CONFIG', async () => {
                const dispatch = vi.fn().mockResolvedValue({status: 204});
                // @ts-ignore
                await hooks.runWorkflowForContext(makeOctokit(dispatch), pushCtx, new Set<GhaHook>([mergeHook]), 1);
                const vars = JSON.parse(dispatch.mock.calls[0][0].inputs.SERIALIZED_VARIABLES);
                expect(vars).not.toHaveProperty("HOOK_CONFIG");
            });
        });

        describe('claimRun dedupe', () => {
            const runInsert = {
                name: "namespace1-module1-hook1",
                head_sha: "after_sha",
                merge_commit_sha: "after_sha",
                pipeline_run_name: "namespace1-module1-hook1-after_sha",
                workflow_run_inputs: {},
                pr_number: null,
                pr_check_id: 1,
                hook: "onBranchMerge" as const,
                repo_full_name: "owner_login/repo_name",
                hook_config: "trusted",
            };

            it('first claim inserts', async () => {
                existingRunsMock.mockResolvedValueOnce([]);
                const claimed = await hooks.claimRun(runInsert, "main");
                expect(claimed).toEqual(expect.objectContaining({id: 42}));
                expect(insertMock).toHaveBeenCalledWith({...runInsert, branch: "main"});
                expect(runsFindMock).toHaveBeenCalledWith({
                    repo_full_name: "owner_login/repo_name",
                    name: "namespace1-module1-hook1",
                    merge_commit_sha: "after_sha",
                    hook: "onBranchMerge",
                    hook_config: "trusted",
                    branch: "main",
                });
                expect(txQueryMock).toHaveBeenCalledTimes(1);
                // find and insert both go through the tx
                expect(gha_workflow_runs).toHaveBeenCalledTimes(2);
                expect(gha_workflow_runs).toHaveBeenNthCalledWith(1, txMock);
                expect(gha_workflow_runs).toHaveBeenNthCalledWith(2, txMock);
                // lock keys
                const lockQuery = txQueryMock.mock.calls[0][0];
                const values: unknown[] = [];
                lockQuery.format({
                    escapeIdentifier: (n: string) => n,
                    formatValue: (v: unknown) => {
                        values.push(v);
                        return {placeholder: "?", value: v};
                    }
                });
                expect(values).toEqual(["owner_login/repo_name", "dispatch:main"]);
            });

            it('same sha on a different branch is not deduped', async () => {
                // a row for this sha exists on "main" only; the lookup is scoped to the branch, so it finds nothing
                existingRunsMock.mockImplementationOnce(async () => {
                    const query = runsFindMock.mock.calls[runsFindMock.mock.calls.length - 1][0];
                    return query.branch === "main" ? [{id: 7, status: null, conclusion: null, workflow_run_id: null}] : [];
                });
                const claimed = await hooks.claimRun(runInsert, "release");
                expect(claimed).toEqual(expect.objectContaining({id: 42}));
                expect(runsFindMock).toHaveBeenCalledWith({
                    repo_full_name: "owner_login/repo_name",
                    name: "namespace1-module1-hook1",
                    merge_commit_sha: "after_sha",
                    hook: "onBranchMerge",
                    hook_config: "trusted",
                    branch: "release",
                });
                expect(insertMock).toHaveBeenCalledWith({...runInsert, branch: "release"});
            });

            it('failed earlier dispatch does not block retry', async () => {
                existingRunsMock.mockResolvedValueOnce([{id: 7, status: "completed", conclusion: "failure", workflow_run_id: null}]);
                const claimed = await hooks.claimRun(runInsert, "main");
                expect(claimed).toEqual(expect.objectContaining({id: 42}));
                expect(insertMock).toHaveBeenCalledWith({...runInsert, branch: "main"});
            });

            it('failed run that was bound to a workflow run still blocks', async () => {
                existingRunsMock.mockResolvedValueOnce([{id: 7, status: "completed", conclusion: "failure", workflow_run_id: 99}]);
                expect(await hooks.claimRun(runInsert, "main")).toBeNull();
            });

            it('second claim for same prefix and merge sha returns null', async () => {
                existingRunsMock.mockResolvedValueOnce([{id: 7, status: null, conclusion: null, workflow_run_id: null}]);
                const claimed = await hooks.claimRun(runInsert, "main");
                expect(claimed).toBeNull();
                expect(insertMock).not.toHaveBeenCalled();
            });

            it('deduped hook is not dispatched and is reported deduped', async () => {
                existingRunsMock.mockResolvedValueOnce([{id: 7, status: null, conclusion: null, workflow_run_id: null}]);
                const dispatch = vi.fn().mockResolvedValue({status: 204});
                const triggered = await hooks.runWorkflowForContext(
                    // @ts-ignore
                    makeOctokit(dispatch), pushCtx, new Set<GhaHook>([mergeHook]), 1);
                expect(dispatch).not.toHaveBeenCalled();
                expect(insertMock).not.toHaveBeenCalled();
                expect(triggered).toEqual([{
                    name: "namespace1-module1-hook1-after_sha",
                    inputs: expect.any(Object),
                    deduped: true
                }]);
            });

            it('does not dispatch and reports an error when claiming fails', async () => {
                dbTxMock.mockRejectedValueOnce(new Error("lock timeout"));
                const dispatch = vi.fn().mockResolvedValue({status: 204});
                const triggered = await hooks.runWorkflowForContext(
                    // @ts-ignore
                    makeOctokit(dispatch), pushCtx, new Set<GhaHook>([mergeHook]), 1);
                expect(dispatch).not.toHaveBeenCalled();
                expect(triggered).toEqual([expect.objectContaining({
                    name: "namespace1-module1-hook1-after_sha",
                    error: expect.stringContaining("Failed to record workflow run")
                })]);
            });

            it('claimRun filters by the run hook and hook_config', async () => {
                existingRunsMock.mockResolvedValueOnce([]);
                const draftRun = {...runInsert, hook: "onPush" as const, hook_config: "draft"};
                await hooks.claimRun(draftRun, "agent/x");
                expect(runsFindMock).toHaveBeenCalledWith({
                    repo_full_name: "owner_login/repo_name",
                    name: "namespace1-module1-hook1",
                    merge_commit_sha: "after_sha",
                    hook: "onPush",
                    hook_config: "draft",
                    branch: "agent/x",
                });
                expect(insertMock).toHaveBeenCalledWith({...draftRun, branch: "agent/x"});
            });

            it('onPullRequest hooks never call claimRun', async () => {
                const dispatch = vi.fn().mockResolvedValue({status: 204});
                const prHook = {...mergeHook, hook: "onPullRequest" as HookType};
                const spy = vi.spyOn(hooks, "claimRun");
                await hooks.runWorkflowForContext(
                    // @ts-ignore
                    makeOctokit(dispatch), pushCtx, new Set<GhaHook>([prHook]), 1);
                expect(spy).not.toHaveBeenCalled();
                expect(dispatch).toHaveBeenCalledTimes(1);
                spy.mockRestore();
            });
        });
    });

});
