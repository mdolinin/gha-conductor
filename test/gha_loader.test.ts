import {vi, describe, beforeEach, afterEach, expect, it} from "vitest";
import {GhaLoader, normalizeDirectPush, resolveFileChangesMatcher} from "../src/gha_loader.js";
import {Logger} from "probot";
import * as fs from "fs";

const cloneMock = vi.fn().mockReturnValue(Promise.resolve(""));
const cwdMock = vi.fn();
const checkoutBranchMock = vi.fn();
const revparseMock = vi.fn().mockReturnValue(Promise.resolve("branchheadsha1234567890\n"));
const globMock = vi.fn().mockImplementation(() => {
    return ["folder1/.gha.yaml", "folder2/.gha.yaml"];
});
const findAllMock = vi.fn().mockReturnValue([
    {
        repo_full_name: "repo_full_name",
        branch: "branch",
        hook: "onPullRequest",
        hook_name: "build",
        pipeline_name: "common-job",
        pipeline_ref: "main",
        pipeline_run_values: {params: {COMMAND: "make build"}},
        trigger_conditions: {fileChangesMatchAny: ["namespaces/domain-b/projects/example-c/**"]},
        shared_params: {ROOT_DIR: "namespaces/domain-b/projects/example-c"},
        pipeline_unique_prefix: "domain-b-example-c-build",
        path_to_gha_yaml: "folder1/.gha.yaml"
    },
    {
        repo_full_name: "repo_full_name",
        branch: "branch",
        hook: "onPullRequest",
        hook_name: "remove",
        pipeline_name: "common-job",
        pipeline_ref: "main",
        pipeline_run_values: {params: {COMMAND: "make remove"}},
        trigger_conditions: {fileChangesMatchAny: ["namespaces/domain-b/projects/example-c/**"]},
        shared_params: {ROOT_DIR: "namespaces/domain-b/projects/example-c"},
        pipeline_unique_prefix: "domain-b-example-c-remove",
        path_to_gha_yaml: "folder2/.gha.yaml"
    }
]);
const firstMock = vi.fn().mockReturnValue(Promise.resolve(null));
const orderByAscMock = vi.fn().mockImplementation(() => {
    return {
        first: firstMock
    }
});
const selectMock = vi.fn().mockImplementation(() => {
    return {
        orderByAsc: orderByAscMock
    }
});
const findMock = vi.fn().mockImplementation(() => {
    return {
        all: findAllMock,
        select: selectMock
    }
});
const deleteMock = vi.fn();
const updateMock = vi.fn();
const insertMock = vi.fn();
const countMock = vi.fn().mockReturnValue(0);
// gha_hooks(x) below ignores whatever connection/transaction object it's given and always
// returns the same set of mocks, so the fake "tx" handed to callers here can be a bare stub -
// it only needs enough shape to satisfy withBranchLock's advisory-lock query.
const txQueryMock = vi.fn().mockReturnValue(Promise.resolve([]));
const dbTxMock = vi.fn().mockImplementation((fn: (tx: unknown) => unknown) => {
    return fn({query: txQueryMock});
});

vi.mock('glob', () => {
    return {
        glob: () => globMock()
    }
});

vi.mock('../src/db/database', async (importOriginal) => {
    const mod = await importOriginal();
    return {
        // @ts-ignore
        ...mod,
        default: {tx: (fn: (tx: unknown) => unknown) => dbTxMock(fn)},
        gha_hooks: vi.fn(() => {
            return {
                find: findMock,
                delete: deleteMock,
                update: updateMock,
                insert: insertMock,
                count: countMock
            };
        })
    }
});

const ghaYamlExample = `
moduleName: example-c
teamNamespace: domain-b

sharedParams:
  ROOT_DIR: "namespaces/domain-b/projects/example-c"

defaultFileChangeTrigger: &defaultFileChangeTrigger
  - "namespaces/domain-b/projects/example-c/**"

onPullRequest:
  - name: build
    pipelineRef:
      name: common-job
      ref: main
    pipelineRunValues:
      params:
        COMMAND: make build
    triggerConditions:
      fileChangesMatchAny: *defaultFileChangeTrigger

  - name: test
    pipelineRef:
      name: common-job
    pipelineRunValues:
      params:
        COMMAND: make test
    triggerConditions:
      fileChangesMatchAny:
        - "namespaces/domain-b/projects/example-c/tests/test.sh"

onBranchMerge:
  - name: release
    pipelineRef:
      name: common-job
    pipelineRunValues:
      params:
        COMMAND: >-
          make release
    triggerConditions:
      destinationBranchMatchesAny:
        - 'main'
      fileChangesMatchAny: *defaultFileChangeTrigger

onPullRequestClose:
  - name: cleanup
    pipelineRef:
      name: common-job
    pipelineRunValues:
      params:
        COMMAND: >-
          make clean
    triggerConditions:
      destinationBranchMatchesAny:
        - 'main'
      fileChangesMatchAny: *defaultFileChangeTrigger

onSlashCommand:
  - name: validate-before-merge
    pipelineRef:
      name: generic-job
    pipelineRunValues:
      params:
        COMMAND: make \${command} \${args}
    triggerConditions:
      slashCommands:
        - "validate"
      fileChangesMatchAny: *defaultFileChangeTrigger
`;

let readFileSyncMockCounter = 0;

vi.mock('fs', async (importOriginal) => {
    const mod = await importOriginal();
    return {
        // @ts-ignore
        ...mod,
        existsSync: vi.fn().mockReturnValue(true),
        rmSync: vi.fn(),
        mkdirSync: vi.fn(),
        readFileSync: vi.fn().mockImplementation((path: string, options: string) => {
            readFileSyncMockCounter++;
            if (path.includes(".gha.yaml")) {
                return ghaYamlExample;
            }
            // @ts-ignore
            return mod.readFileSync(path, options);
        }),
        statSync: vi.fn().mockImplementation(() => {
            return {
                isFile: vi.fn().mockReturnValue(false),
                isDirectory: vi.fn().mockReturnValue(true)
            }
        })
    }
});

const logMock = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
};

describe('gha loader', () => {
    const ghaLoader = new GhaLoader(logMock as unknown as Logger);

    beforeEach(() => {
        // @ts-ignore
        ghaLoader.createGit = () => ({
            clone: cloneMock,
            cwd: cwdMock,
            checkoutBranch: checkoutBranchMock,
            revparse: revparseMock
        });
    });

    afterEach(() => {
        readFileSyncMockCounter = 0;
        vi.clearAllMocks();
    });

    it('should load all gha yaml files from github repo and reinsert all hooks into db, when repo and branch provided to loader', async () => {
        const octokit = {
            auth: vi.fn().mockImplementation(() => {
                return {
                    token: "sekret-installation-token"
                }
            }),
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaHooksFromRepo(octokit, "repo_full_name", "branch", ".gha.yaml");
        expect(octokit.auth).toHaveBeenCalledWith({type: "installation"});
        expect(cloneMock).toHaveBeenCalledWith("https://x-access-token:sekret-installation-token@github.com/repo_full_name.git", expect.stringMatching(RegExp('.*repo_full_name')));
        expect(cwdMock).toHaveBeenCalledWith({path: expect.stringMatching(RegExp('.*repo_full_name')), root: true});
        expect(checkoutBranchMock).toHaveBeenCalledWith("branch", "origin/branch");
        expect(globMock).toHaveBeenCalled();
        expect(readFileSyncMockCounter).toBe(2);
        expect(deleteMock).toHaveBeenCalledTimes(1)
        expect(insertMock).toHaveBeenCalledTimes(10);
        for (const mockFn of [logMock.debug, logMock.info, logMock.warn, logMock.error]) {
            for (const call of mockFn.mock.calls) {
                expect(call.join(' ')).not.toContain("sekret-installation-token");
            }
        }
    });

    it('should not leak the installation token in logs, when cloning the repo fails', async () => {
        const octokit = {
            auth: vi.fn().mockImplementation(() => {
                return {
                    token: "sekret-clone-failure-token"
                }
            }),
        };
        cloneMock.mockReturnValueOnce(Promise.resolve("fatal: could not clone"));
        // @ts-ignore
        await ghaLoader.loadAllGhaHooksFromRepo(octokit, "repo_full_name", "branch", ".gha.yaml");
        expect(logMock.error).toHaveBeenCalledWith("Error cloning https://x-access-token:***@github.com/repo_full_name.git repo fatal: could not clone");
        for (const mockFn of [logMock.debug, logMock.info, logMock.warn, logMock.error]) {
            for (const call of mockFn.mock.calls) {
                expect(call.join(' ')).not.toContain("sekret-clone-failure-token");
            }
        }
    });

    it('should clean up the clone directory after successfully loading hooks, so it does not accumulate on disk across every branch ever full-reloaded', async () => {
        const octokit = {
            auth: vi.fn().mockImplementation(() => {
                return {token: "token"}
            }),
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaHooksFromRepo(octokit, "repo_full_name_cleanup", "cleanup-branch", ".gha.yaml");
        expect(fs.rmSync).toHaveBeenCalledWith(
            expect.stringMatching(RegExp('.*repo_full_name_cleanup.*cleanup-branch')),
            {recursive: true, force: true}
        );
    });

    it('should clean up the clone directory, even when an error is thrown while parsing hooks', async () => {
        const octokit = {
            auth: vi.fn().mockImplementation(() => {
                return {token: "token"}
            }),
        };
        globMock.mockImplementationOnce(() => {
            throw new Error("glob blew up");
        });
        // @ts-ignore
        await ghaLoader.loadAllGhaHooksFromRepo(octokit, "repo_full_name_cleanup_error", "branch", ".gha.yaml");
        expect(fs.rmSync).toHaveBeenCalledWith(
            expect.stringMatching(RegExp('.*repo_full_name_cleanup_error.*branch')),
            {recursive: true, force: true}
        );
        expect(logMock.error).toHaveBeenCalled();
    });

    it('should check yaml is valid, when gha yaml file is changed in PR', async () => {
        const ghaYamlNotValid = `
        moduleName: 
        -example-c
        teamNamespace: domain-b
        
        sharedParams:
          ROOT_DIR: "namespaces/domain-b/projects/example-c"
        
        defaultFileChangeTrigger: &defaultFileChangeTrigger
          - "namespaces/domain-b/projects/example-c/**"
        
        onPullRequest:
          - name: build
            pipelineRef:
              name: common-job
              ref: main
            pipelineRunValues:
              params:
                COMMAND: make build
            triggerConditions:
              fileChangesMatchAny: *defaultFileChangeTrigger
        
        onBranchMerge: []
        `;
        const octokit = {
            request: vi.fn().mockImplementation(() => {
                return {
                    data: {
                        content: Buffer.from(ghaYamlNotValid).toString('base64'),
                    },
                    status: 200
                }
            }),
        };
        const diffEntries = [
            {
                filename: ".gha.yaml",
                contents_url: "contents_url",
            },
            {
                filename: "test.sh",
                contents_url: "contents_url1",
            }
        ];
        // @ts-ignore
        const annotationsForCheck = await ghaLoader.validateGhaYamlFiles(octokit, ".gha.yaml", diffEntries);
        expect(annotationsForCheck).toEqual([
            {
                annotation_level: "failure",
                end_column: 9,
                end_line: 3,
                message: "Implicit keys need to be on a single line at line 3, column 9:\n\n        moduleName: \n        -example-c\n        ^\n",
                path: ".gha.yaml",
                start_column: 9,
                start_line: 3
            }
        ]);
        expect(octokit.request).toHaveBeenCalledWith("contents_url");
        expect(findMock).not.toHaveBeenCalled();
        expect(findAllMock).not.toHaveBeenCalled();
    });

    it('should validate against json schema, when gha yaml file is changed in PR', async () => {
        const ghaYamlMissingRequiredParam = `
        moduleName: example-c
        teamNamespace: domain-b
        
        sharedParams:
          ROOT_DIR: "namespaces/domain-b/projects/example-c"
        
        defaultFileChangeTrigger: &defaultFileChangeTrigger
          - "namespaces/domain-b/projects/example-c/**"
        
        onPullRequest:
          - name: build
            pipelineRef:
              name: common-job
              ref: main
            pipelineRunValues:
              params:
                COMMAND: make build
            trigger2Conditions:
              fileChangesMatchAny: *defaultFileChangeTrigger
        
        onBranchMerge: []
        `;
        const octokit = {
            request: vi.fn().mockImplementation(() => {
                return {
                    data: {
                        content: Buffer.from(ghaYamlMissingRequiredParam).toString('base64'),
                    },
                    status: 200
                }
            }),
        };
        const diffEntries = [
            {
                filename: ".gha.yaml",
                contents_url: "contents_url",
            },
            {
                filename: "test.sh",
                contents_url: "contents_url1",
            }
        ];
        // @ts-ignore
        const annotationsForCheck = await ghaLoader.validateGhaYamlFiles(octokit, ".gha.yaml", diffEntries);
        expect(annotationsForCheck).toEqual([
            {
                annotation_level: "failure",
                end_column: 13,
                end_line: 12,
                message: "must have required property 'triggerConditions'",
                path: ".gha.yaml",
                start_column: 13,
                start_line: 12,
            },
            {
                annotation_level: "failure",
                end_column: 13,
                end_line: 12,
                message: "must match a schema in anyOf",
                path: ".gha.yaml",
                start_column: 13,
                start_line: 12,
            }
        ]);
        expect(octokit.request).toHaveBeenCalledWith("contents_url");
        expect(findMock).not.toHaveBeenCalled();
        expect(findAllMock).not.toHaveBeenCalled();
    });

    it('should validate that pipeline unique prefix is unique, when gha yaml file is changed in PR', async () => {
        const ghaYamlWithNonUniqueNames = `
        moduleName: example-c
        teamNamespace: domain-b
        
        sharedParams:
          ROOT_DIR: "namespaces/domain-b/projects/example-c"
        
        defaultFileChangeTrigger: &defaultFileChangeTrigger
          - "namespaces/domain-b/projects/example-c/**"
        
        onPullRequest:
          - name: build
            pipelineRef:
              name: common-job
              ref: main
            pipelineRunValues:
              params:
                COMMAND: make build
            triggerConditions:
              fileChangesMatchAny: *defaultFileChangeTrigger
        
        onBranchMerge: []
        `;
        const octokit = {
            request: vi.fn().mockImplementation(() => {
                return {
                    data: {
                        content: Buffer.from(ghaYamlWithNonUniqueNames).toString('base64'),
                    },
                    status: 200
                }
            }),
        };
        const diffEntries = [
            {
                filename: ".gha.yaml",
                contents_url: "contents_url",
            },
            {
                filename: "test.sh",
                contents_url: "contents_url1",
            }
        ];
        // @ts-ignore
        const annotationsForCheck = await ghaLoader.validateGhaYamlFiles(octokit, ".gha.yaml", diffEntries);
        expect(annotationsForCheck).toEqual([
            {
                annotation_level: "failure",
                end_column: 19,
                end_line: 12,
                message: "Pipeline unique prefix domain-b-example-c-build is not unique (same name used in folder1/.gha.yaml,folder2/.gha.yaml files)",
                path: ".gha.yaml",
                start_column: 19,
                start_line: 12,
            }
        ]);
        expect(octokit.request).toHaveBeenCalledWith("contents_url");
        expect(findMock).toHaveBeenCalledWith({
            pipeline_unique_prefix: "domain-b-example-c-build",
            path_to_gha_yaml: expect.objectContaining({
                "__query": expect.anything(),
                "__special": {
                    query: ".gha.yaml",
                    type: "not",
                }
            })
        });
        expect(findAllMock).toHaveBeenCalled();
    });

    it('should load all hooks, when at least one of gha yaml changes in commit', async () => {
        const octokit = {
            rest: {
                repos: {
                    getContent: vi.fn().mockImplementation(() => {
                        return {
                            data: {
                                content: Buffer.from(ghaYamlExample).toString('base64'),
                            },
                            status: 200
                        }
                    })
                }
            }
        };
        const commits = [
            {
                added: ["folder1/.gha.yaml"],
                modified: [],
                removed: ["folder2/.gha.yaml"],
            },
            {
                added: [],
                modified: ["folder1/subfolder1/.gha.yaml"],
                removed: [],
            }
        ];
        // @ts-ignore
        await ghaLoader.loadGhaHooksFromCommits(octokit, "repo/full_name", "branch", ".gha.yaml", commits);
        expect(octokit.rest.repos.getContent).toHaveBeenNthCalledWith(1, {
            owner: "repo",
            path: "folder1/.gha.yaml",
            ref: "branch",
            repo: "full_name"
        });
        expect(octokit.rest.repos.getContent).toHaveBeenNthCalledWith(2, {
            owner: "repo",
            path: "folder1/subfolder1/.gha.yaml",
            ref: "branch",
            repo: "full_name"
        });
        expect(deleteMock).toHaveBeenNthCalledWith(1, {
            repo_full_name: "repo/full_name",
            branch: "branch",
            path_to_gha_yaml: "folder2/.gha.yaml"
        });
        expect(deleteMock).toHaveBeenNthCalledWith(2, {
            repo_full_name: "repo/full_name",
            branch: "branch",
            path_to_gha_yaml: "folder1/subfolder1/.gha.yaml"
        });
        expect(insertMock).toHaveBeenCalledTimes(10);
    });

    it('should load all hooks, when one of gha yaml changes in the PR', async () => {
        const octokit = {
            request: vi.fn().mockImplementation(() => {
                return {
                    data: {
                        content: Buffer.from(ghaYamlExample).toString('base64'),
                    },
                    status: 200
                }
            })
        };
        const diffEntries = [
            {
                filename: "file1",
                contents_url: "file1_contents_url",
                status: "added"
            },
            {
                filename: ".gha.yaml",
                contents_url: "modified_contents_url",
                status: "modified"
            },
            {
                filename: "remove/.gha.yaml",
                contents_url: "remove_contents_url",
                status: "removed"
            },
            {
                filename: "rename/.gha.yaml.disabled",
                previous_filename: "rename/.gha.yaml",
                contents_url: "rename_contents_url",
                status: "renamed"
            }
        ];
        // @ts-ignore
        const hooks = await ghaLoader.loadGhaHooks(octokit, ".gha.yaml", diffEntries);
        expect(hooks).toEqual({
            hookFilesModified: new Set([".gha.yaml", "remove/.gha.yaml", "rename/.gha.yaml"]), hooks: [
                {
                    "branch": "",
                    "destination_branch_matcher": null,
                    "file_changes_matcher": "namespaces/domain-b/projects/example-c/**",
                    "hook": "onPullRequest",
                    "hook_name": "build",
                    "path_to_gha_yaml": ".gha.yaml",
                    "pipeline_name": "common-job",
                    "pipeline_params": {"COMMAND": "make build"},
                    "pipeline_ref": "main",
                    "pipeline_unique_prefix": "domain-b-example-c-build",
                    "repo_full_name": "",
                    "shared_params": {"ROOT_DIR": "namespaces/domain-b/projects/example-c"},
                    "slash_command": undefined
                }, {
                    "branch": "",
                    "destination_branch_matcher": null,
                    "file_changes_matcher": "namespaces/domain-b/projects/example-c/tests/test.sh",
                    "hook": "onPullRequest",
                    "hook_name": "test",
                    "path_to_gha_yaml": ".gha.yaml",
                    "pipeline_name": "common-job",
                    "pipeline_params": {"COMMAND": "make test"},
                    "pipeline_ref": undefined,
                    "pipeline_unique_prefix": "domain-b-example-c-test",
                    "repo_full_name": "",
                    "shared_params": {"ROOT_DIR": "namespaces/domain-b/projects/example-c"},
                    "slash_command": undefined
                }, {
                    "branch": "",
                    "destination_branch_matcher": "main",
                    "file_changes_matcher": "namespaces/domain-b/projects/example-c/**",
                    "hook": "onBranchMerge",
                    "hook_name": "release",
                    "path_to_gha_yaml": ".gha.yaml",
                    "pipeline_name": "common-job",
                    "pipeline_params": {"COMMAND": "make release"},
                    "pipeline_ref": undefined,
                    "pipeline_unique_prefix": "domain-b-example-c-release",
                    "repo_full_name": "",
                    "shared_params": {"ROOT_DIR": "namespaces/domain-b/projects/example-c"},
                    "slash_command": undefined
                }, {
                    "branch": "",
                    "destination_branch_matcher": null,
                    "file_changes_matcher": "namespaces/domain-b/projects/example-c/**",
                    "hook": "onPullRequestClose",
                    "hook_name": "cleanup",
                    "path_to_gha_yaml": ".gha.yaml",
                    "pipeline_name": "common-job",
                    "pipeline_params": {"COMMAND": "make clean"},
                    "pipeline_ref": undefined,
                    "pipeline_unique_prefix": "domain-b-example-c-cleanup",
                    "repo_full_name": "",
                    "shared_params": {"ROOT_DIR": "namespaces/domain-b/projects/example-c"},
                    "slash_command": undefined
                },
                {
                    "branch": "",
                    "destination_branch_matcher": null,
                    "file_changes_matcher": "namespaces/domain-b/projects/example-c/**",
                    "hook": "onSlashCommand",
                    "hook_name": "validate-before-merge",
                    "path_to_gha_yaml": ".gha.yaml",
                    "pipeline_name": "generic-job",
                    "pipeline_params": {
                        "COMMAND": "make ${command} ${args}"
                    },
                    "pipeline_unique_prefix": "domain-b-example-c-validate-before-merge",
                    "repo_full_name": "",
                    "shared_params": {
                        "ROOT_DIR": "namespaces/domain-b/projects/example-c"
                    },
                    "slash_command": "validate"
                }]
        });
        expect(octokit.request).toHaveBeenCalledTimes(1);
        expect(octokit.request).toHaveBeenCalledWith("modified_contents_url");
    });

    it('should load gha yaml files for the branch, when there is no existing hooks for the branch', async () => {
        const octokit = {
            auth: vi.fn().mockImplementation(() => {
                return {
                    token: "token2"
                }
            }),
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaYamlForBranchIfNew(octokit, "repo_full_name2", "branch");
        expect(countMock).toHaveBeenCalledWith({repo_full_name: "repo_full_name2", branch: "branch"});
        expect(octokit.auth).toHaveBeenCalledWith({type: "installation"});
        expect(cloneMock).toHaveBeenCalledWith("https://x-access-token:token2@github.com/repo_full_name2.git", expect.stringMatching(RegExp('.*repo_full_name2')));
        expect(cwdMock).toHaveBeenCalledWith({path: expect.stringMatching(RegExp('.*repo_full_name2')), root: true});
        expect(checkoutBranchMock).toHaveBeenCalledWith("branch", "origin/branch");
        expect(globMock).toHaveBeenCalled();
        expect(deleteMock).toHaveBeenCalledTimes(1)
        expect(readFileSyncMockCounter).toBe(2);
        expect(insertMock).toHaveBeenCalledTimes(10);
    });

    it('should acquire a per-branch advisory lock before touching the hooks cache', async () => {
        const octokit = {
            auth: vi.fn().mockImplementation(() => {
                return {token: "token5"}
            }),
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaYamlForBranchIfNew(octokit, "org/repo_locked", "branch");
        expect(dbTxMock).toHaveBeenCalledTimes(1);
        expect(txQueryMock).toHaveBeenCalledTimes(1);
        const lockQuery = txQueryMock.mock.calls[0][0];
        const {text, values} = lockQuery.format({
            escapeIdentifier: (s: string) => `"${s}"`,
            formatValue: (v: unknown, i: number) => ({placeholder: `$${i + 1}`, value: v})
        });
        expect(text).toContain("pg_advisory_xact_lock");
        expect(values).toEqual(["org/repo_locked", "branch"]);
    });

    it('should not throw and should log, when acquiring the branch lock fails', async () => {
        dbTxMock.mockImplementationOnce(() => {
            throw new Error("connection terminated unexpectedly");
        });
        const octokit = {
            auth: vi.fn()
        };
        // @ts-ignore
        await expect(ghaLoader.loadAllGhaYamlForBranchIfNew(octokit, "org/repo_lock_fails", "branch")).resolves.toBeUndefined();
        expect(logMock.error).toHaveBeenCalledWith(expect.any(Error), expect.stringContaining("Error acquiring hooks cache lock"));
        expect(countMock).not.toHaveBeenCalled();
        expect(cloneMock).not.toHaveBeenCalled();
    });

    it('should do nothing, when branch hooks cache already matches the branch current HEAD', async () => {
        countMock.mockReturnValueOnce(3267);
        firstMock.mockReturnValueOnce(Promise.resolve({branch_head_sha: "currentsha"}));
        const octokit = {
            rest: {
                repos: {
                    getBranch: vi.fn().mockImplementation(() => {
                        return {data: {commit: {sha: "currentsha"}}}
                    }),
                    compareCommitsWithBasehead: vi.fn(),
                    getContent: vi.fn()
                }
            }
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaYamlForBranchIfNew(octokit, "org/repo_fresh", "branch", ".gha.yaml");
        expect(octokit.rest.repos.getBranch).toHaveBeenCalledWith({owner: "org", repo: "repo_fresh", branch: "branch"});
        expect(octokit.rest.repos.compareCommitsWithBasehead).not.toHaveBeenCalled();
        expect(octokit.rest.repos.getContent).not.toHaveBeenCalled();
        expect(cloneMock).not.toHaveBeenCalled();
        expect(insertMock).not.toHaveBeenCalled();
        expect(updateMock).not.toHaveBeenCalled();
    });

    it('should reconcile only the changed hook file, when branch hooks cache is stale relative to current HEAD', async () => {
        countMock.mockReturnValueOnce(3267);
        firstMock.mockReturnValueOnce(Promise.resolve({branch_head_sha: "oldsha"}));
        const octokit = {
            rest: {
                repos: {
                    getBranch: vi.fn().mockImplementation(() => {
                        return {data: {commit: {sha: "newsha"}}}
                    }),
                    compareCommitsWithBasehead: vi.fn().mockImplementation(() => {
                        return {
                            data: {
                                files: [
                                    {filename: "unrelated.ts", status: "modified"},
                                    {filename: "folder1/.gha.yaml", status: "modified"},
                                    {filename: "folder2/.gha.yaml", status: "removed"}
                                ]
                            }
                        }
                    }),
                    getContent: vi.fn().mockImplementation(() => {
                        return {
                            data: {
                                content: Buffer.from(ghaYamlExample).toString('base64'),
                            }
                        }
                    })
                }
            }
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaYamlForBranchIfNew(octokit, "org/repo_stale", "branch", ".gha.yaml");
        expect(octokit.rest.repos.compareCommitsWithBasehead).toHaveBeenCalledWith({owner: "org", repo: "repo_stale", basehead: "oldsha...newsha"});
        expect(octokit.rest.repos.getContent).toHaveBeenCalledTimes(1);
        expect(octokit.rest.repos.getContent).toHaveBeenCalledWith({owner: "org", repo: "repo_stale", path: "folder1/.gha.yaml", ref: "newsha"});
        expect(deleteMock).toHaveBeenCalledWith({repo_full_name: "org/repo_stale", branch: "branch", path_to_gha_yaml: "folder2/.gha.yaml"});
        expect(deleteMock).toHaveBeenCalledWith({repo_full_name: "org/repo_stale", branch: "branch", path_to_gha_yaml: "folder1/.gha.yaml"});
        expect(insertMock).toHaveBeenCalledTimes(5);
        expect(updateMock).toHaveBeenCalledWith({repo_full_name: "org/repo_stale", branch: "branch"}, {branch_head_sha: "newsha"});
        expect(cloneMock).not.toHaveBeenCalled();
    });

    it('should reconcile a renamed hook file by deleting the old path and reloading the new one, when branch hooks cache is stale', async () => {
        countMock.mockReturnValueOnce(3267);
        firstMock.mockReturnValueOnce(Promise.resolve({branch_head_sha: "oldsha"}));
        const octokit = {
            rest: {
                repos: {
                    getBranch: vi.fn().mockImplementation(() => {
                        return {data: {commit: {sha: "newsha"}}}
                    }),
                    compareCommitsWithBasehead: vi.fn().mockImplementation(() => {
                        return {
                            data: {
                                files: [
                                    {filename: "folder1/.gha.yaml.disabled", previous_filename: "folder1/.gha.yaml", status: "renamed"}
                                ]
                            }
                        }
                    }),
                    getContent: vi.fn()
                }
            }
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaYamlForBranchIfNew(octokit, "org/repo_renamed", "branch", ".gha.yaml");
        expect(deleteMock).toHaveBeenCalledWith({repo_full_name: "org/repo_renamed", branch: "branch", path_to_gha_yaml: "folder1/.gha.yaml"});
        expect(octokit.rest.repos.getContent).not.toHaveBeenCalled();
        expect(insertMock).not.toHaveBeenCalled();
        expect(updateMock).toHaveBeenCalledWith({repo_full_name: "org/repo_renamed", branch: "branch"}, {branch_head_sha: "newsha"});
    });

    it('should skip the staleness check, when fetching the branch current HEAD fails', async () => {
        countMock.mockReturnValueOnce(3267);
        const octokit = {
            rest: {
                repos: {
                    getBranch: vi.fn().mockImplementation(() => {
                        throw new Error("network error");
                    }),
                    compareCommitsWithBasehead: vi.fn(),
                    getContent: vi.fn()
                }
            }
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaYamlForBranchIfNew(octokit, "org/repo_getbranch_fails", "branch", ".gha.yaml");
        expect(firstMock).not.toHaveBeenCalled();
        expect(octokit.rest.repos.compareCommitsWithBasehead).not.toHaveBeenCalled();
        expect(cloneMock).not.toHaveBeenCalled();
        expect(insertMock).not.toHaveBeenCalled();
        expect(deleteMock).not.toHaveBeenCalled();
    });

    it('should fall back to a full reload, when comparing commits fails', async () => {
        countMock.mockReturnValueOnce(3267);
        firstMock.mockReturnValueOnce(Promise.resolve({branch_head_sha: "oldsha"}));
        const octokit = {
            rest: {
                repos: {
                    getBranch: vi.fn().mockImplementation(() => {
                        return {data: {commit: {sha: "newsha"}}}
                    }),
                    compareCommitsWithBasehead: vi.fn().mockImplementation(() => {
                        throw new Error("compare API error");
                    })
                }
            },
            auth: vi.fn().mockImplementation(() => {
                return {token: "token4"}
            })
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaYamlForBranchIfNew(octokit, "org/repo_compare_fails", "branch", ".gha.yaml");
        expect(cloneMock).toHaveBeenCalledWith("https://x-access-token:token4@github.com/org/repo_compare_fails.git", expect.stringMatching(RegExp('.*org/repo_compare_fails')));
        expect(checkoutBranchMock).toHaveBeenCalledWith("branch", "origin/branch");
        expect(insertMock).toHaveBeenCalledTimes(10);
    });

    it('should force a full reload, when branch has cached hooks but no recorded head sha (predates staleness tracking)', async () => {
        countMock.mockReturnValueOnce(3267);
        firstMock.mockReturnValueOnce(Promise.resolve(null));
        const octokit = {
            rest: {
                repos: {
                    getBranch: vi.fn().mockImplementation(() => {
                        return {data: {commit: {sha: "currentsha"}}}
                    }),
                    compareCommitsWithBasehead: vi.fn()
                }
            },
            auth: vi.fn().mockImplementation(() => {
                return {token: "token3"}
            })
        };
        // @ts-ignore
        await ghaLoader.loadAllGhaYamlForBranchIfNew(octokit, "org/repo_legacy", "branch", ".gha.yaml");
        expect(octokit.rest.repos.compareCommitsWithBasehead).not.toHaveBeenCalled();
        expect(cloneMock).toHaveBeenCalledWith("https://x-access-token:token3@github.com/org/repo_legacy.git", expect.stringMatching(RegExp('.*org/repo_legacy')));
        expect(checkoutBranchMock).toHaveBeenCalledWith("branch", "origin/branch");
        expect(insertMock).toHaveBeenCalledTimes(10);
    });

    it('should delete all hooks from db, when branch is deleted', async () => {
        await ghaLoader.deleteAllGhaHooksForBranch("repo_full_name3", "branch3");
        expect(deleteMock).toHaveBeenCalledWith({repo_full_name: "repo_full_name3", branch: "branch3"});
    });

    it('should not corrupt each other\'s clone/checkout state, when two full-reloads for different branches of the same repo run concurrently', async () => {
        // Each call must get its own git instance and its own clone directory, keyed by branch,
        // so that call A's checkoutBranch never runs against a cwd that call B most recently set.
        const instances: { target: string | undefined, branch: string | undefined }[] = [];
        // @ts-ignore
        ghaLoader.createGit = () => {
            const instance: { target: string | undefined, branch: string | undefined } = {target: undefined, branch: undefined};
            instances.push(instance);
            return {
                clone: vi.fn().mockImplementation(async () => {
                    // yield so the other concurrent call's clone/cwd/checkout can interleave
                    await new Promise(resolve => setTimeout(resolve, 0));
                    return "";
                }),
                cwd: vi.fn().mockImplementation(async ({path: cwdPath}: { path: string }) => {
                    instance.target = cwdPath;
                    await new Promise(resolve => setTimeout(resolve, 0));
                }),
                checkoutBranch: vi.fn().mockImplementation(async (branch: string) => {
                    instance.branch = branch;
                })
            };
        };
        const rmSyncCalls: string[] = [];
        // @ts-ignore
        vi.mocked(fs.rmSync).mockImplementation((target: string) => {
            rmSyncCalls.push(target);
        });

        const octokit = {
            auth: vi.fn().mockImplementation(() => {
                return {token: "token"};
            }),
        };
        await Promise.all([
            // @ts-ignore
            ghaLoader.loadAllGhaHooksFromRepo(octokit, "shared_repo", "branch-x", ".gha.yaml"),
            // @ts-ignore
            ghaLoader.loadAllGhaHooksFromRepo(octokit, "shared_repo", "branch-y", ".gha.yaml")
        ]);

        expect(instances).toHaveLength(2);
        // each call's own git instance must have checked out its own branch inside its own target dir
        for (const instance of instances) {
            expect(instance.target).toEqual(expect.stringContaining(instance.branch as string));
        }
        // the two calls must not have shared (or clobbered) a clone directory
        const targets = instances.map(instance => instance.target);
        expect(new Set(targets).size).toBe(2);
        // rmSync fires twice per call now (defensive clear before clone, cleanup after use) - what
        // matters is that only the two branch-scoped paths were ever touched, never a shared one
        expect(new Set(rmSyncCalls)).toEqual(new Set(targets));
    });

});

describe('resolveFileChangesMatcher', () => {
    it('should keep repo-root-relative patterns unchanged', () => {
        expect(resolveFileChangesMatcher("namespaces/platform/**", "namespaces/platform/.gha-hooks.yaml")).toBe("namespaces/platform/**");
        expect(resolveFileChangesMatcher("settings.gradle", "namespaces/platform/.gha-hooks.yaml")).toBe("settings.gradle");
        expect(resolveFileChangesMatcher("!./ignored", "a/.gha-hooks.yaml")).toBe("!./ignored");
    });

    it('should resolve ./ patterns against the directory of the declaring hooks file', () => {
        expect(resolveFileChangesMatcher("./settings.gradle", "namespaces/platform/.gha-hooks.yaml")).toBe("namespaces/platform/settings.gradle");
        expect(resolveFileChangesMatcher("./gradle/scripts/**", "namespaces/platform/.gha-hooks.yaml")).toBe("namespaces/platform/gradle/scripts/**");
        expect(resolveFileChangesMatcher("./**", "a/b/.gha-hooks.yaml")).toBe("a/b/**");
    });

    it('should strip ./ for a hooks file at the repo root', () => {
        expect(resolveFileChangesMatcher("./settings.gradle", ".gha-hooks.yaml")).toBe("settings.gradle");
    });
});

describe('gha loader with ./ matchers', () => {
    it('should store resolved ./ matchers for every hook type, when hooks file is nested', async () => {
        const ghaLoader = new GhaLoader(logMock as unknown as Logger);
        const yaml = `
moduleName: platform
teamNamespace: core
onPullRequest:
  - name: build
    pipelineRef: {name: common-job}
    pipelineRunValues: {params: {}}
    triggerConditions:
      fileChangesMatchAny: ["./settings.gradle", "gradle/**"]
onBranchMerge:
  - name: release
    pipelineRef: {name: common-job}
    pipelineRunValues: {params: {}}
    triggerConditions:
      destinationBranchMatchesAny: ["main"]
      fileChangesMatchAny: ["./src/**"]
onPullRequestClose:
  - name: cleanup
    pipelineRef: {name: common-job}
    pipelineRunValues: {params: {}}
    triggerConditions:
      fileChangesMatchAny: ["./src/**"]
onSlashCommand:
  - name: validate
    pipelineRef: {name: common-job}
    pipelineRunValues: {params: {}}
    triggerConditions:
      slashCommands: ["validate"]
      fileChangesMatchAny: ["./src/**"]
`;
        const octokit = {
            request: vi.fn().mockResolvedValue({data: {content: Buffer.from(yaml).toString('base64')}, status: 200})
        };
        const diffEntries = [{filename: "namespaces/platform/.gha-hooks.yaml", contents_url: "url", status: "modified"}];
        // @ts-ignore
        const {hooks} = await ghaLoader.loadGhaHooks(octokit, ".gha-hooks.yaml", diffEntries);
        expect(hooks.map((h: any) => [h.hook, h.file_changes_matcher])).toEqual([
            ["onPullRequest", "namespaces/platform/settings.gradle"],
            ["onPullRequest", "gradle/**"],
            ["onBranchMerge", "namespaces/platform/src/**"],
            ["onPullRequestClose", "namespaces/platform/src/**"],
            ["onSlashCommand", "namespaces/platform/src/**"],
        ]);
    });
});

describe('onPush hooks', () => {
    it('getGhaHooks emits one onPush row per hook with resolved file matchers', async () => {
        const ghaLoader = new GhaLoader(logMock as unknown as Logger);
        const yaml = `
moduleName: example-app
teamNamespace: platform
onPush:
  - name: on-push
    pipelineRef: {name: common-job, ref: main}
    pipelineRunValues: {params: {A: b}}
    triggerConditions:
      branchMatchesAny: ["main"]
      fileChangesMatchAny: ["./src/**", "docs/**"]
      pusherIsAny: ["release-bot"]
      anyOf:
        - fileChangesMatchAny: ["./lib/**"]
          commitMessageContainsAny: ["bump"]
        - pusherIsAny: ["agent-bot"]
`;
        const octokit = {
            request: vi.fn().mockResolvedValue({data: {content: Buffer.from(yaml).toString('base64')}, status: 200})
        };
        const diffEntries = [{filename: "apps/example-app/.gha.yaml", contents_url: "url", status: "added"}];
        // @ts-ignore
        const {hooks} = await ghaLoader.loadGhaHooks(octokit, ".gha.yaml", diffEntries);
        expect(hooks).toHaveLength(1);
        expect(hooks[0]).toMatchObject({
            hook: "onPush",
            hook_name: "on-push",
            file_changes_matcher: "",
            destination_branch_matcher: null,
            pipeline_unique_prefix: "platform-example-app-on-push",
            pipeline_name: "common-job",
            pipeline_ref: "main",
            pipeline_params: {A: "b"},
            slash_command: undefined,
            push_trigger_conditions: {
                branchMatchesAny: ["main"],
                fileChangesMatchAny: ["apps/example-app/src/**", "docs/**"],
                pusherIsAny: ["release-bot"],
                anyOf: [
                    {fileChangesMatchAny: ["apps/example-app/lib/**"], commitMessageContainsAny: ["bump"]},
                    {pusherIsAny: ["agent-bot"]},
                ],
            },
        });
        expect(hooks[0].direct_push_pushers).toBeUndefined();
    });
});

describe('directPush schema', () => {
    const loader = new GhaLoader({info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn()} as unknown as Logger);

    const buildYaml = (hook: string, directPushBlock: string, extraConditions = "") => `
moduleName: example-c
teamNamespace: domain-b

sharedParams:
  ROOT_DIR: "namespaces/domain-b/projects/example-c"

${hook === "onPullRequest" ? "" : "onPullRequest: []\n\n"}${hook}:
  - name: release
    pipelineRef:
      name: common-job
      ref: main
    pipelineRunValues:
      params:
        COMMAND: make release
    triggerConditions:
${hook === "onBranchMerge" ? "      destinationBranchMatchesAny:\n        - main\n" : ""}${extraConditions}      fileChangesMatchAny:
        - "namespaces/domain-b/projects/example-c/**"
${directPushBlock}`;

    const validate = async (yaml: string) => {
        // no other hooks registered, so the unique-prefix check cannot add annotations
        findAllMock.mockReturnValueOnce([]);
        const octokit = {
            request: vi.fn().mockResolvedValue({
                data: {content: Buffer.from(yaml).toString('base64')},
                status: 200
            }),
        };
        const diffEntries = [{filename: ".gha.yaml", contents_url: "contents_url"}];
        // @ts-ignore
        return loader.validateGhaYamlFiles(octokit, ".gha.yaml", diffEntries);
    };

    const merge = (directPush: string) => buildYaml("onBranchMerge", directPush);

    it('accepts directPush with pusherIsAny only', async () => {
        const annotations = await validate(merge(`      directPush:
        pusherIsAny:
          - release-bot
`));
        expect(annotations).toEqual([]);
    });

    it('accepts pusherIsAny with release-bot[bot]', async () => {
        const annotations = await validate(merge(`      directPush:
        pusherIsAny:
          - "release-bot[bot]"
        commitMessageContainsAny:
          - "[release]"
`));
        expect(annotations).toEqual([]);
    });

    it('rejects empty pusherIsAny', async () => {
        const annotations = await validate(merge(`      directPush:
        pusherIsAny: []
`));
        expect(annotations.length).toBeGreaterThanOrEqual(1);
    });

    it('rejects empty-string pusher', async () => {
        const annotations = await validate(merge(`      directPush:
        pusherIsAny:
          - ""
`));
        expect(annotations.length).toBeGreaterThanOrEqual(1);
    });

    it('rejects unknown key in directPush', async () => {
        const annotations = await validate(merge(`      directPush:
        pusherIsAny:
          - release-bot
        unknownKey: true
`));
        expect(annotations.length).toBeGreaterThanOrEqual(1);
    });

    it('rejects commitMessageContainsAny entry shorter than 3 chars', async () => {
        const annotations = await validate(merge(`      directPush:
        pusherIsAny:
          - release-bot
        commitMessageContainsAny:
          - "ab"
`));
        expect(annotations.length).toBeGreaterThanOrEqual(1);
    });

    it('rejects empty commitMessageContainsAny', async () => {
        const annotations = await validate(merge(`      directPush:
        pusherIsAny:
          - release-bot
        commitMessageContainsAny: []
`));
        expect(annotations.length).toBeGreaterThanOrEqual(1);
    });

    it('rejects directPush under onPullRequest', async () => {
        const annotations = await validate(buildYaml("onPullRequest", `      directPush:
        pusherIsAny:
          - release-bot
`));
        expect(annotations.length).toBeGreaterThanOrEqual(1);
    });
});

describe('normalizeDirectPush', () => {
    it('fails closed on malformed input', () => {
        expect(normalizeDirectPush({pusherIsAny: "release-bot"})).toBeNull();
        expect(normalizeDirectPush({pusherIsAny: []})).toBeNull();
        expect(normalizeDirectPush({pusherIsAny: [""]})).toBeNull();
        expect(normalizeDirectPush({pusherIsAny: ["a"], commitMessageContainsAny: ["ab"]})).toBeNull();
        expect(normalizeDirectPush({pusherIsAny: ["a"], commitMessageContainsAny: []})).toBeNull();
        expect(normalizeDirectPush(undefined)).toBeNull();
    });

    it('normalizes valid input', () => {
        expect(normalizeDirectPush({
            pusherIsAny: ["release-bot"],
            commitMessageContainsAny: ["promote example-app"]
        })).toEqual({pushers: ["release-bot"], messageMatchers: ["promote example-app"]});
        expect(normalizeDirectPush({pusherIsAny: ["release-bot"]})).toEqual({pushers: ["release-bot"]});
    });
});

describe('getGhaHooks directPush', () => {
    const warn = vi.fn();
    const loader = new GhaLoader({info: vi.fn(), error: vi.fn(), warn, debug: vi.fn()} as unknown as Logger);
    const build = (extra: object, hook = "onBranchMerge") => ({
        moduleName: "example-c",
        teamNamespace: "domain-b",
        [hook]: [{
            name: "release",
            pipelineRef: {name: "common-job", ref: "main"},
            pipelineRunValues: {params: {COMMAND: "make release"}},
            triggerConditions: {
                ...(hook === "onBranchMerge" ? {destinationBranchMatchesAny: ["main"]} : {}),
                fileChangesMatchAny: ["a/**", "b/**"],
                ...extra
            }
        }]
    });
    const flatten = (yaml: object) =>
        // @ts-ignore private
        loader.getGhaHooks(yaml, ".gha.yaml", "org/repo", "main", "sha") as any[];

    it('copies directPush onto every flattened onBranchMerge row', () => {
        const hooks = flatten(build({directPush: {pusherIsAny: ["release-bot"], commitMessageContainsAny: ["promote example-app"]}}));
        expect(hooks).toHaveLength(2);
        for (const h of hooks) {
            expect(h.direct_push_pushers).toEqual(["release-bot"]);
            expect(h.direct_push_message_matchers).toEqual(["promote example-app"]);
        }
    });

    it('omits the fields when not opted in', () => {
        const hooks = flatten(build({}));
        for (const h of hooks) {
            expect(h).not.toHaveProperty("direct_push_pushers");
            expect(h).not.toHaveProperty("direct_push_message_matchers");
        }
    });

    it('warns and omits the fields when directPush is malformed', () => {
        warn.mockClear();
        const hooks = flatten(build({directPush: {pusherIsAny: []}}));
        expect(hooks).toHaveLength(2);
        expect(hooks[0]).not.toHaveProperty("direct_push_pushers");
        expect(warn).toHaveBeenCalled();
    });

    it('directPush under onPullRequest is ignored', () => {
        const hooks = flatten(build({directPush: {pusherIsAny: ["release-bot"]}}, "onPullRequest"));
        expect(hooks).toHaveLength(2);
        for (const h of hooks) expect(h).not.toHaveProperty("direct_push_pushers");
    });
});

describe('onPush schema', () => {
    const loader = new GhaLoader({info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn()} as unknown as Logger);

    const buildYaml = (triggerConditions: string) => `
moduleName: example-c
teamNamespace: domain-b

onPullRequest: []

onPush:
  - name: deploy
    pipelineRef:
      name: common-job
    pipelineRunValues:
      params:
        COMMAND: make deploy
    triggerConditions:
${triggerConditions}
`;

    const validate = async (yaml: string) => {
        findAllMock.mockReturnValueOnce([]);
        const octokit = {
            request: vi.fn().mockResolvedValue({
                data: {content: Buffer.from(yaml).toString('base64')},
                status: 200
            }),
        };
        const diffEntries = [{filename: ".gha.yaml", contents_url: "contents_url"}];
        // @ts-ignore
        return loader.validateGhaYamlFiles(octokit, ".gha.yaml", diffEntries);
    };

    const failures = (annotations: any[]) => annotations.filter(a => a.annotation_level === "failure");

    it('accepts the documented example', async () => {
        const annotations = await validate(buildYaml(`      branchMatchesAny: ["main"]
      anyOf:
        - commitMessageContainsAny:
            - "[deploy example-app]"
          fileChangesMatchAny:
            - "apps/example-app/**"
        - pusherIsAny: ["release-bot"]`));
        expect(annotations).toEqual([]);
    });

    it('accepts a top-level pusherIsAny with an entry that has only fileChangesMatchAny', async () => {
        const annotations = await validate(buildYaml(`      branchMatchesAny: ["main"]
      pusherIsAny: ["release-bot"]
      anyOf:
        - fileChangesMatchAny: ["apps/example-app/**"]`));
        expect(annotations).toEqual([]);
    });

    const invalid: Array<[string, string]> = [
        ['an empty anyOf', `      branchMatchesAny: ["main"]
      pusherIsAny: ["release-bot"]
      anyOf: []`],
        ['an empty anyOf entry', `      branchMatchesAny: ["main"]
      pusherIsAny: ["release-bot"]
      anyOf:
        - {}`],
        ['an entry with only fileChangesMatchAny and no top-level pusher or message', `      branchMatchesAny: ["main"]
      anyOf:
        - fileChangesMatchAny: ["apps/example-app/**"]`],
        ['a too short pusherIsAny string', `      branchMatchesAny: ["main"]
      pusherIsAny: ["ab"]`],
        ['an unknown key in triggerConditions', `      branchMatchesAny: ["main"]
      pusherIsAny: ["release-bot"]
      foo: ["bar"]`],
        ['an unknown key in an anyOf entry', `      branchMatchesAny: ["main"]
      anyOf:
        - pusherIsAny: ["release-bot"]
          foo: ["bar"]`],
        ['a missing branchMatchesAny', `      pusherIsAny: ["release-bot"]`],
    ];

    it.each(invalid)('rejects %s', async (_name, conditions) => {
        const annotations = await validate(buildYaml(conditions));
        expect(failures(annotations).length).toBeGreaterThan(0);
    });
});

describe('gha yaml schema ajv strict mode', () => {
    it('compiles without strict-mode warnings', async () => {
        const {Ajv} = await import("ajv");
        const schema = (await import("../src/schemas/gha_yaml_schema.json", {with: {type: "json"}})).default;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            new Ajv({allErrors: true}).compile(schema);
            expect(warn).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });
});
