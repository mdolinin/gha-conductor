import {afterEach, describe, expect, it, vi} from "vitest";
import {
    GhaChecks,
    GITHUB_CHECK_BYTESIZE_LIMIT,
    PRCheckAction,
    PRCheckName,
    ReRunPayload,
    SyncStatusPayload
} from "../src/gha_checks.js";
import pullRequestOpenedPayload from "./fixtures/pull_request.opened.json" with {type: "json"};
import workflowJobQueuedPayload from "./fixtures/workflow_job.queued.json" with {type: "json"};
import workflowJobInProgressPayload from "./fixtures/workflow_job.in_progress.json" with {type: "json"};
import workflowJobCompletedPayload from "./fixtures/workflow_job.completed.json" with {type: "json"};
import checkRunRequestedActionPayload from "./fixtures/check_run.requested_action.json" with {type: "json"};
import checkRunReRequestedPayload from "./fixtures/check_run.rerequested.json" with {type: "json"};

import {TriggeredWorkflow} from "../src/hooks.js";
import {Logger} from "probot";

const insertMock = vi.fn();
const findAllSuccess = vi.fn().mockImplementation(() => {
    return [
        {
            id: 1,
            name: 'gha-checks-1234567890',
            head_sha: '1234567890',
            merge_commit_sha: '1234567890',
            pipeline_run_name: 'gha-checks-1234567890',
            workflow_run_inputs: {},
            pr_number: 1,
            hook: 'onPullRequest',
            status: 'completed',
            pr_check_id: 4,
            conclusion: 'success',
            workflow_run_id: 5,
            check_run_id: 6,
            repo_full_name: 'test/repo'
        }
    ]
});
let findAllMock = findAllSuccess;
const defaultFindOne = (query: any) => {
    return {
        id: 1,
        name: 'gha-checks-1234567890',
        head_sha: '1234567890',
        merge_commit_sha: '1234567890',
        pipeline_run_name: query.pipeline_run_name,
        workflow_run_inputs: {},
        pr_number: 1,
        hook: 'onPullRequest',
        check_run_id: 2,
        pr_check_id: 3,
        workflow_run_id: 5,
        repo_full_name: query.repo_full_name || 'test/repo'
    }
};
const findOneMock = vi.fn().mockImplementation(defaultFindOne);
// `find(query).orderByDesc(col).first()` - by default returns the same record findOne would
const findFirstMock = vi.fn().mockImplementation((query) => findOneMock(query));
const findMock = vi.fn().mockImplementation((query) => {
    return {
        all: findAllMock,
        orderByDesc: () => ({first: () => findFirstMock(query)}),
    }
});
const updateMock = vi.fn();

vi.mock('../src/db/database', async (importOriginal) => {
    const mod = await importOriginal();
    return {
        // @ts-ignore
        ...mod,
        gha_workflow_runs: vi.fn(() => {
            return {
                insert: insertMock,
                find: findMock,
                findOne: findOneMock,
                update: updateMock,
            };
        })
    }
});

const logMock = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
};

describe('gha_checks', () => {
    const checks = new GhaChecks(logMock as unknown as Logger);

    afterEach(() => {
        vi.clearAllMocks();
        findFirstMock.mockImplementation((query) => findOneMock(query));
    });

    it('should create check if workflow run got error on attempt to trigger', async () => {
        const merge_commit_sha = '1234567890';
        let mock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 1,
                    status: 'completed',
                },
                status: 201,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    create: mock
                }
            }
        }
        const erroredWorkflow: TriggeredWorkflow =
            {
                name: "namespace1-module1-hook1-b2a4cf69f2f60bc8d91cd23dcd80bf571736dee8",
                inputs: {
                    "PIPELINE_NAME": "namespace1-module1-hook1",
                },
                error: "ref feature/1 is not exist"
            };
        // @ts-ignore
        await checks.createWorkflowRunCheckErrored(octokit, pullRequestOpenedPayload.pull_request, 'onPullRequest', merge_commit_sha, erroredWorkflow);
        expect(mock).toHaveBeenCalledWith({
            completed_at: expect.anything(),
            conclusion: "failure",
            head_sha: pullRequestOpenedPayload.pull_request.head.sha,
            name: "namespace1-module1-hook1",
            output: {
                summary: expect.stringContaining("ref feature/1 is not exist"),
                title: "Workflow run errored"
            },
            owner: "mdolinin",
            repo: "mono-repo-example",
            status: "completed",
        });
        expect(updateMock).toHaveBeenCalledWith({
            pipeline_run_name: erroredWorkflow.name,
            repo_full_name: "mdolinin/mono-repo-example"
        }, {
            status: "completed",
            check_run_id: 1,
            workflow_run_url: "https://github.com/mdolinin/mono-repo-example/pull/27/checks?check_run_id=1"
        });
    });

    it('create pr-status check with status queued for PR event', async () => {
        const checkRunId = 1234;
        const hookType = 'onBranchMerge';
        const merge_commit_sha = '1234567890';
        let createCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: checkRunId,
                },
                status: 201,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    create: createCheckMock
                }
            }
        }
        // @ts-ignore
        const checkRun = await checks.createPRCheck(octokit, pullRequestOpenedPayload.pull_request, hookType, merge_commit_sha);
        expect(createCheckMock).toHaveBeenCalledWith({
            owner: pullRequestOpenedPayload.repository.owner.login,
            repo: pullRequestOpenedPayload.repository.name,
            name: PRCheckName.PRMerge,
            head_sha: merge_commit_sha,
            status: "queued",
            started_at: expect.anything(),
            output: {
                title: "Processing hooks",
                summary: `Processing hooks for ${hookType} to determine workflows to run`,
            }
        })
        expect(checkRun.checkRunId).toBe(checkRunId);
        expect(checkRun.checkName).toBe(PRCheckName.PRMerge);
        expect(checkRun.checkRunUrl).toBe(`https://github.com/mdolinin/mono-repo-example/pull/27/checks?check_run_id=${checkRunId}`);
        expect(checkRun.hookType).toBe(hookType);
    });

    it('update pr-status check if no pipelines triggered', async () => {
        const prCheck = {
            checkRunId: 1,
            checkName: PRCheckName.PRMerge,
            checkRunUrl: 'https://github.com/mdolinin/mono-repo-example/pull/27/checks?check_run_id=1',
            hookType: 'onBranchMerge'
        }
        let updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: prCheck.checkRunId,
                },
                status: 201,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                }
            }
        }
        // @ts-ignore
        const checkRunUrl = await checks.updatePRCheckNoPipelinesTriggered(octokit, pullRequestOpenedPayload.pull_request, prCheck);
        expect(updateCheckMock).toHaveBeenCalledWith({
            owner: pullRequestOpenedPayload.repository.owner.login,
            repo: pullRequestOpenedPayload.repository.name,
            check_run_id: prCheck.checkRunId,
            status: "completed",
            conclusion: "success",
            completed_at: expect.anything(),
            output: {
                title: "No workflows to run",
                summary: `No workflows to run for hook ${prCheck.hookType}`
            },
        })
        expect(checkRunUrl).toBe(prCheck.checkRunUrl);
    });

    it('update pr-status check with annotations if yaml validation failed', async () => {
        const prCheck = {
            checkRunId: 1,
            checkName: PRCheckName.PRStatus,
            checkRunUrl: 'https://github.com/mdolinin/mono-repo-example/pull/27/checks?check_run_id=1',
            hookType: 'onPullRequest'
        }
        const annotationsForCheck = [{
            annotation_level: "failure" as "failure" | "warning" | "notice",
            message: "Unknown error",
            path: ".gha.yaml",
            start_line: 1,
            end_line: 1,
            start_column: 1,
            end_column: 1
        }];
        let updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: prCheck.checkRunId,
                },
                status: 201,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                }
            }
        }
        // @ts-ignore
        const checkRunUrl = await checks.updatePRCheckWithAnnotations(octokit, pullRequestOpenedPayload.pull_request, prCheck, annotationsForCheck);
        expect(updateCheckMock).toHaveBeenCalledWith({
            owner: pullRequestOpenedPayload.repository.owner.login,
            repo: pullRequestOpenedPayload.repository.name,
            check_run_id: prCheck.checkRunId,
            status: "completed",
            conclusion: "failure",
            completed_at: expect.anything(),
            output: {
                summary: "Issues found in .gha.yml files",
                title: "Issues found in .gha.yml files",
                annotations: annotationsForCheck
            },
        });
        expect(checkRunUrl).toBe(prCheck.checkRunUrl);
    });

    it('sends at most 50 annotations and says how many more there were', async () => {
        const prCheck = {checkRunId: 1, checkName: PRCheckName.PRStatus, checkRunUrl: 'u', hookType: 'onPullRequest'};
        const annotationsForCheck = Array.from({length: 53}, (_, i) => ({
            annotation_level: "failure" as const,
            message: `error ${i}`,
            path: ".gha.yaml",
            start_line: i + 1,
            end_line: i + 1,
            start_column: 1,
            end_column: 1
        }));
        const updateCheckMock = vi.fn().mockResolvedValue({data: {id: 1}});
        const octokit = {rest: {checks: {update: updateCheckMock}}};
        // @ts-ignore
        await checks.updatePRCheckWithAnnotations(octokit, pullRequestOpenedPayload.pull_request, prCheck, annotationsForCheck);
        const output = updateCheckMock.mock.calls[0][0].output;
        expect(output.annotations).toEqual(annotationsForCheck.slice(0, 50));
        expect(output.summary).toBe("Issues found in .gha.yml files\n\n3 more annotations not shown.");
        expect(output.title).toBe("Issues found in .gha.yml files");
    });

    it('create pr-status check when all pipelines failed to start', async () => {
        const prCheck = {
            checkRunId: 2,
            checkName: PRCheckName.PRStatus,
            checkRunUrl: 'https://github.com/mdolinin/mono-repo-example/pull/27/checks?check_run_id=2',
            hookType: 'onPullRequest'
        }
        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: prCheck.checkRunId,
                },
                status: 201,
            }
        });
        const downloadJobLogsForWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: 'logs',
                status: 200,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                },
                actions: {
                    downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunMock
                }
            }
        }
        const erroredWorkflows: TriggeredWorkflow[] = [{
            name: "namespace2-module2-hook2-1234567890",
            inputs: {
                "PIPELINE_NAME": "namespace2-module2-hook2-1234567890",
            },
            error: "ref feature/2 is not exist"
        }];
        // @ts-ignore
        const checkRunUrl = await checks.updatePRCheckForAllErroredPipelines(octokit, pullRequestOpenedPayload.pull_request, prCheck, erroredWorkflows);
        expect(updateCheckMock).toHaveBeenCalledWith({
            owner: pullRequestOpenedPayload.repository.owner.login,
            repo: pullRequestOpenedPayload.repository.name,
            check_run_id: prCheck.checkRunId,
            status: "completed",
            conclusion: "failure",
            completed_at: expect.anything(),
            output: {
                summary: expect.stringContaining("ref feature/2 is not exist"),
                title: "All workflows errored. Nothing to do"
            },
        });
        expect(updateMock).toHaveBeenCalledWith({
            hook: 'onPullRequest',
            pr_check_id: prCheck.checkRunId,
            pr_number: pullRequestOpenedPayload.pull_request.number,
        }, {
            pr_conclusion: "failure",
        });
        expect(checkRunUrl).toBe(prCheck.checkRunUrl);
    });

    it('update pr-status check for triggered pipelines', async () => {
        const prCheck = {
            checkRunId: 3,
            checkName: PRCheckName.PRStatus,
            checkRunUrl: 'https://github.com/mdolinin/mono-repo-example/pull/27/checks?check_run_id=3',
            hookType: 'onPullRequest'
        }
        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: prCheck.checkRunId,
                },
                status: 201,
            }
        });
        const downloadJobLogsForWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: 'logs',
                status: 200,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                },
                actions: {
                    downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunMock
                }
            }
        }
        // @ts-ignore
        const checkRunUrl = await checks.updatePRCheckForTriggeredPipelines(octokit, pullRequestOpenedPayload.pull_request, prCheck);
        expect(findMock).toHaveBeenCalledWith({
            pr_number: pullRequestOpenedPayload.pull_request.number,
            pr_check_id: prCheck.checkRunId,
            hook: 'onPullRequest'
        });
        expect(findAllMock).toHaveBeenCalled();
        expect(updateCheckMock).toHaveBeenCalledWith({
            owner: pullRequestOpenedPayload.repository.owner.login,
            repo: pullRequestOpenedPayload.repository.name,
            check_run_id: prCheck.checkRunId,
            status: "queued",
            output: {
                title: "Workflow runs are queued",
                summary: expect.anything()
            },
            actions: [
                {
                    description: "Sync current workflow status",
                    identifier: "sync-status",
                    label: "Sync status",
                }
            ]
        });
        expect(downloadJobLogsForWorkflowRunMock).toHaveBeenCalledTimes(1);
        expect(updateMock).toHaveBeenCalledTimes(0);
        expect(checkRunUrl).toBe(prCheck.checkRunUrl);
    });

    it('should update check, when workflow run queued', async () => {
        const createCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 1,
                    status: 'queued',
                    details_url: ''
                },
                status: 201,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    create: createCheckMock
                }
            }
        };
        // @ts-ignore
        await checks.updateWorkflowRunCheckQueued(octokit, workflowJobQueuedPayload);
        expect(findFirstMock).toHaveBeenCalledWith({
            pipeline_run_name: workflowJobQueuedPayload.workflow_job.name,
            repo_full_name: "mdolinin/mono-repo-example",
            workflow_run_id: workflowJobQueuedPayload.workflow_job.run_id
        });
        expect(createCheckMock).toHaveBeenCalledWith({
            details_url: 'https://github.com/mdolinin/mono-repo-example/actions/runs/7856385885',
            head_sha: 'b2a4cf69f2f60bc8d91cd23dcd80bf571736dee8',
            name: 'domain-a-example-b-build',
            status: 'queued',
            owner: workflowJobQueuedPayload.repository.owner.login,
            repo: workflowJobQueuedPayload.repository.name,
            started_at: expect.anything(),
            output: {
                title: "Workflow runs are queued",
                summary: expect.anything()
            }
        });
        expect(updateMock).toHaveBeenCalledWith({id: 1}, {
            check_run_id: 1,
            status: "queued",
            workflow_job_id: 21439086539,
            workflow_run_id: workflowJobQueuedPayload.workflow_job.run_id,
            workflow_run_url: ''
        });
    });

    it('should update check, when workflow run in progress', async () => {
        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 2,
                    status: 'in_progress',
                    details_url: ''
                },
                status: 200,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                }
            }
        }
        // @ts-ignore
        await checks.updateWorkflowRunCheckInProgress(octokit, workflowJobInProgressPayload);
        expect(findFirstMock).toHaveBeenCalledWith({
            pipeline_run_name: workflowJobInProgressPayload.workflow_job.name,
            repo_full_name: "mdolinin/mono-repo-example",
            workflow_run_id: workflowJobInProgressPayload.workflow_job.run_id
        });
        expect(updateCheckMock).toHaveBeenCalledWith({
            check_run_id: 2,
            output: expect.anything(),
            owner: workflowJobInProgressPayload.repository.owner.login,
            repo: workflowJobInProgressPayload.repository.name,
            status: "in_progress",
        });
        expect(updateMock).toHaveBeenCalledWith({
            pipeline_run_name: workflowJobInProgressPayload.workflow_job.name,
            repo_full_name: "mdolinin/mono-repo-example",
            check_run_id: 2,
        }, {
            status: "in_progress",
            conclusion: null
        });
    });

    it('should update check, when workflow run completed', async () => {
        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 2,
                    status: 'completed',
                    details_url: '',
                    conclusion: 'success'
                },
                status: 200,
            }
        });
        const downloadJobLogsForWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: 'logs',
                status: 200,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                },
                actions: {
                    downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunMock
                }
            }
        }
        // @ts-ignore
        await checks.updateWorkflowRunCheckCompleted(octokit, workflowJobCompletedPayload);
        expect(findFirstMock).toHaveBeenCalledWith({
            pipeline_run_name: workflowJobCompletedPayload.workflow_job.name,
            repo_full_name: "mdolinin/mono-repo-example",
            workflow_run_id: workflowJobCompletedPayload.workflow_job.run_id
        });
        expect(updateCheckMock).toHaveBeenCalledWith({
            check_run_id: 2,
            output: expect.anything(),
            conclusion: "success",
            completed_at: expect.anything(),
            owner: workflowJobCompletedPayload.repository.owner.login,
            repo: workflowJobCompletedPayload.repository.name,
            status: "completed",
        });
        expect(updateMock).toHaveBeenCalledWith({
            pipeline_run_name: workflowJobCompletedPayload.workflow_job.name,
            repo_full_name: "mdolinin/mono-repo-example",
            check_run_id: 2,
        }, {
            status: "completed",
            conclusion: "success"
        });
    });

    describe('when the queued event never created the run check', () => {
        const unbound = (query: any) => ({...defaultFindOne(query), check_run_id: null, workflow_run_id: null, workflow_job_id: null});

        afterEach(() => {
            findOneMock.mockImplementation(defaultFindOne);
        });

        it.each([
            ['not bound to a run yet', null],
            ['bound to this run', workflowJobCompletedPayload.workflow_job.run_id],
        ])('creates the check on completed when the row is %s, binds the run and then completes it', async (_, boundRunId) => {
            findOneMock.mockImplementation((query: any) => ({...unbound(query), workflow_run_id: boundRunId}));
            const createCheckMock = vi.fn().mockResolvedValue({data: {id: 42, status: 'queued', details_url: 'url'}});
            const updateCheckMock = vi.fn().mockResolvedValue({data: {id: 42, status: 'completed'}});
            const octokit = {
                rest: {
                    checks: {create: createCheckMock, update: updateCheckMock},
                    actions: {downloadJobLogsForWorkflowRun: vi.fn().mockResolvedValue({data: 'logs'})},
                }
            };
            // @ts-ignore
            await checks.updateWorkflowRunCheckCompleted(octokit, workflowJobCompletedPayload);
            expect(createCheckMock).toHaveBeenCalledWith(expect.objectContaining({
                name: 'domain-a-example-b-build',
                status: 'queued',
                details_url: `https://github.com/mdolinin/mono-repo-example/actions/runs/${workflowJobCompletedPayload.workflow_job.run_id}`,
            }));
            expect(updateMock).toHaveBeenCalledWith({id: 1}, {
                workflow_run_id: workflowJobCompletedPayload.workflow_job.run_id,
                workflow_job_id: workflowJobCompletedPayload.workflow_job.id,
                status: 'queued',
                check_run_id: 42,
                workflow_run_url: 'url',
            });
            expect(updateCheckMock).toHaveBeenCalledWith(expect.objectContaining({check_run_id: 42, status: 'completed', conclusion: 'success'}));
            expect(updateMock).toHaveBeenCalledWith(expect.objectContaining({check_run_id: 42}), {status: 'completed', conclusion: 'success'});
            expect(logMock.warn).toHaveBeenCalledWith(expect.stringContaining('has no check yet'));
        });

        it('does not create the check on in_progress, which can race the queued event', async () => {
            findOneMock.mockImplementation(unbound);
            const createCheckMock = vi.fn();
            const updateCheckMock = vi.fn();
            const octokit = {rest: {checks: {create: createCheckMock, update: updateCheckMock}}};
            // @ts-ignore
            await checks.updateWorkflowRunCheckInProgress(octokit, workflowJobInProgressPayload);
            expect(createCheckMock).not.toHaveBeenCalled();
            expect(updateCheckMock).not.toHaveBeenCalled();
            expect(logMock.warn).toHaveBeenCalledWith(expect.stringContaining('Check run id is not exist'));
        });

        it('leaves a row bound to another workflow run alone', async () => {
            findOneMock.mockImplementation((query: any) => ({...unbound(query), workflow_run_id: 111}));
            const createCheckMock = vi.fn();
            const updateCheckMock = vi.fn();
            const octokit = {rest: {checks: {create: createCheckMock, update: updateCheckMock}}};
            // @ts-ignore
            await checks.updateWorkflowRunCheckCompleted(octokit, workflowJobCompletedPayload);
            expect(createCheckMock).not.toHaveBeenCalled();
            expect(updateCheckMock).not.toHaveBeenCalled();
            expect(updateMock).not.toHaveBeenCalled();
            expect(logMock.warn).toHaveBeenCalledWith(expect.stringContaining('is bound to run 111'));
        });

        it('skips the update when creating the missing check fails', async () => {
            findOneMock.mockImplementation(unbound);
            const createCheckMock = vi.fn().mockRejectedValue(new Error('boom'));
            const updateCheckMock = vi.fn();
            const octokit = {rest: {checks: {create: createCheckMock, update: updateCheckMock}}};
            // @ts-ignore
            await checks.updateWorkflowRunCheckCompleted(octokit, workflowJobCompletedPayload);
            expect(createCheckMock).toHaveBeenCalledTimes(1);
            expect(updateCheckMock).not.toHaveBeenCalled();
            expect(updateMock).not.toHaveBeenCalled();
            expect(logMock.error).toHaveBeenCalledWith(expect.any(Error), expect.stringContaining('as queued'));
        });

        it('does not create a second check when the run already has one', async () => {
            const createCheckMock = vi.fn();
            const updateCheckMock = vi.fn().mockResolvedValue({data: {id: 2, status: 'in_progress'}});
            const octokit = {rest: {checks: {create: createCheckMock, update: updateCheckMock}}};
            // @ts-ignore
            await checks.updateWorkflowRunCheckInProgress(octokit, workflowJobInProgressPayload);
            expect(createCheckMock).not.toHaveBeenCalled();
            expect(updateCheckMock).toHaveBeenCalledWith(expect.objectContaining({check_run_id: 2}));
        });
    });

    it('should fallback to legacy record with null repo_full_name when exact match not found', async () => {
        // Mock findOne to return null on first call (exact match), then return record on second call (fallback)
        const legacyRecord = {
            id: 1,
            name: 'gha-checks-1234567890',
            head_sha: '1234567890',
            merge_commit_sha: '1234567890',
            pipeline_run_name: workflowJobInProgressPayload.workflow_job.name,
            workflow_run_inputs: {},
            pr_number: 1,
            hook: 'onPullRequest',
            check_run_id: 2,
            pr_check_id: 3,
            workflow_run_id: 5,
            repo_full_name: null  // Legacy record without repo_full_name
        };
        // Only the legacy record (NULL repo_full_name) exists for this pipeline run name
        findFirstMock.mockImplementation((query: any) => query.repo_full_name === null ? legacyRecord : null);

        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 2,
                    status: 'in_progress',
                    details_url: ''
                },
                status: 200,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                }
            }
        }
        // @ts-ignore
        await checks.updateWorkflowRunCheckInProgress(octokit, workflowJobInProgressPayload);

        // Verify exact repo matches were tried first, then the legacy fallback with null repo_full_name
        const queriedRepos = findFirstMock.mock.calls.map(([query]) => query.repo_full_name);
        expect(queriedRepos[0]).toEqual("mdolinin/mono-repo-example");
        expect(queriedRepos.at(-1)).toBeNull();
        expect(queriedRepos.indexOf(null)).toBeGreaterThan(queriedRepos.lastIndexOf("mdolinin/mono-repo-example"));
        // Verify check was updated (fallback worked)
        expect(updateCheckMock).toHaveBeenCalledWith({
            check_run_id: 2,
            output: expect.anything(),
            owner: workflowJobInProgressPayload.repository.owner.login,
            repo: workflowJobInProgressPayload.repository.name,
            status: "in_progress",
        });
    });

    it('should log warning when workflow run not found in db (both exact match and fallback fail)', async () => {
        // No record for this pipeline run name, neither for the repo nor legacy
        findFirstMock.mockImplementation(() => null);

        const updateCheckMock = vi.fn();
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                }
            }
        }
        // @ts-ignore
        await checks.updateWorkflowRunCheckInProgress(octokit, workflowJobInProgressPayload);

        // Verify both the exact repo and the legacy (null repo_full_name) lookups were made
        const queriedRepos = findFirstMock.mock.calls.map(([query]) => query.repo_full_name);
        expect(queriedRepos).toContain("mdolinin/mono-repo-example");
        expect(queriedRepos).toContain(null);
        // Verify warning was logged
        expect(logMock.warn).toHaveBeenCalledWith(
            `Workflow run ${workflowJobInProgressPayload.workflow_job.name} is not exist in db`
        );
        // Verify check was NOT updated
        expect(updateCheckMock).not.toHaveBeenCalled();
    });

    it('should update pr-status check, when workflow run in progress', async () => {
        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 2,
                    status: 'in_progress',
                    details_url: ''
                },
                status: 200,
            }
        });
        const downloadJobLogsForWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: 'logs',
                status: 200,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                },
                actions: {
                    downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunMock
                }
            }
        }
        // @ts-ignore
        await checks.updatePRStatusCheckInProgress(octokit, workflowJobInProgressPayload);
        expect(findFirstMock).toHaveBeenCalledWith({
            pipeline_run_name: workflowJobInProgressPayload.workflow_job.name,
            repo_full_name: "mdolinin/mono-repo-example",
            workflow_run_id: workflowJobInProgressPayload.workflow_job.run_id
        });
        expect(findMock).toHaveBeenCalledWith({
            hook: 'onPullRequest',
            pr_check_id: 3,
        });
        expect(findAllMock).toHaveBeenCalled();
        expect(updateCheckMock).toHaveBeenCalledWith({
            check_run_id: 3,
            output: expect.anything(),
            owner: workflowJobInProgressPayload.repository.owner.login,
            repo: workflowJobInProgressPayload.repository.name,
            status: "in_progress",
            actions: [
                {
                    description: "Sync current workflow status",
                    identifier: "sync-status",
                    label: "Sync status",
                }
            ]
        });
        expect(updateMock).not.toHaveBeenCalled();
        expect(logMock.info).toHaveBeenCalledWith(expect.stringMatching(/^Updating pr-status check with id 3 for .* in progress$/));
    });

    it('logs the push-status check name when a direct push run is in progress', async () => {
        findOneMock.mockImplementation((query: any) => ({
            ...defaultFindOne(query), hook: 'onBranchMerge', trigger_event: 'push', pr_number: null,
        }));
        try {
            const octokit = {
                rest: {
                    checks: {update: vi.fn().mockResolvedValue({data: {id: 2}, status: 200})},
                    actions: {downloadJobLogsForWorkflowRun: vi.fn().mockResolvedValue({data: 'logs', status: 200})},
                }
            }
            // @ts-ignore
            await checks.updatePRStatusCheckInProgress(octokit, workflowJobInProgressPayload);
            const lines = logMock.info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith("Updating"));
            expect(lines).toEqual([expect.stringMatching(/^Updating push-status check with id 3 for push 1234567890 in progress$/)]);
        } finally {
            findOneMock.mockImplementation(defaultFindOne);
        }
    });

    it('should update pr-status check, when workflow run completed', async () => {
        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 2,
                    status: 'completed',
                    details_url: '',
                    conclusion: 'success'
                },
                status: 200,
            }
        });
        const downloadJobLogsForWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: 'logs',
                status: 200,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                },
                actions: {
                    downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunMock
                }
            }
        }
        // @ts-ignore
        await checks.updatePRStatusCheckCompleted(octokit, workflowJobCompletedPayload);
        expect(findFirstMock).toHaveBeenCalledWith({
            pipeline_run_name: workflowJobCompletedPayload.workflow_job.name,
            repo_full_name: "mdolinin/mono-repo-example",
            workflow_run_id: workflowJobCompletedPayload.workflow_job.run_id
        });
        expect(findMock).toHaveBeenCalledWith({
            pr_check_id: 3,
        });
        expect(findAllMock).toHaveBeenCalled();
        expect(updateCheckMock).toHaveBeenCalledWith({
            check_run_id: 4,
            output: expect.anything(),
            conclusion: "success",
            completed_at: expect.anything(),
            owner: workflowJobCompletedPayload.repository.owner.login,
            repo: workflowJobCompletedPayload.repository.name,
            status: "completed",
            actions: [
                {
                    description: "Re-run all workflows",
                    identifier: "re-run",
                    label: "Re-run",
                },
                {
                    description: "Sync current workflow status",
                    identifier: "sync-status",
                    label: "Sync status",
                }
            ]
        });
        expect(updateMock).toHaveBeenCalledWith({
            pr_check_id: 4,
        }, {
            pr_conclusion: "success"
        });
    });

    it('should update pr-merge check and add comment to PR, when workflow run completed with failure', async () => {
        findAllMock = vi.fn().mockImplementation(() => {
            return [
                {
                    id: 1,
                    name: 'gha-checks-1234567890',
                    head_sha: '1234567890',
                    merge_commit_sha: '1234567890',
                    pipeline_run_name: 'gha-checks-1234567890',
                    workflow_run_inputs: {},
                    pr_number: 1,
                    hook: 'onBranchMerge',
                    status: 'completed',
                    pr_check_id: 4,
                    conclusion: 'failure',
                    workflow_run_id: 5,
                }
            ]
        });
        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 3,
                    status: 'completed',
                    details_url: '',
                    conclusion: 'failure'
                },
                status: 200,
            }
        });
        const downloadJobLogsForWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: 'logs',
                status: 200,
            }
        });
        const createCommentMock = vi.fn();
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                },
                actions: {
                    downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunMock
                },
                issues: {
                    createComment: createCommentMock
                }
            }
        }
        // @ts-ignore
        await checks.updatePRStatusCheckCompleted(octokit, workflowJobCompletedPayload);
        expect(findFirstMock).toHaveBeenCalledWith({
            pipeline_run_name: workflowJobCompletedPayload.workflow_job.name,
            repo_full_name: "mdolinin/mono-repo-example",
            workflow_run_id: workflowJobCompletedPayload.workflow_job.run_id
        });
        expect(findMock).toHaveBeenCalledWith({
            pr_check_id: 3,
        });
        expect(findAllMock).toHaveBeenCalled();
        findAllMock = findAllSuccess;
        expect(downloadJobLogsForWorkflowRunMock).toBeCalledTimes(1);
        expect(updateCheckMock).toHaveBeenCalledWith({
            check_run_id: 4,
            output: expect.anything(),
            conclusion: "failure",
            completed_at: expect.anything(),
            owner: workflowJobCompletedPayload.repository.owner.login,
            repo: workflowJobCompletedPayload.repository.name,
            status: "completed",
            actions: [
                {
                    description: "Re-run all workflows",
                    identifier: "re-run",
                    label: "Re-run",
                },
                {
                    description: "Sync current workflow status",
                    identifier: "sync-status",
                    label: "Sync status",
                },
                {
                    description: "Re-run failed workflows",
                    identifier: "re-run-failed",
                    label: "Re-run failed",
                }
            ]
        });
        expect(updateMock).toHaveBeenCalledWith({
            pr_check_id: 4,
        }, {
            pr_conclusion: "failure"
        });
        expect(createCommentMock).toHaveBeenCalledWith({
            owner: 'mdolinin',
            repo: 'mono-repo-example',
            issue_number: 1,
            body: expect.stringContaining("# pr-merge completed with failure\n**[Check run](https://github.com/mdolinin/mono-repo-example/runs/4)**"),
        });
    });

    it('should trigger re-run of all workflows, when re-all button clicked', async () => {
        const reRunPayload: ReRunPayload = {
            check_run_id: checkRunRequestedActionPayload.check_run.id,
            owner: checkRunRequestedActionPayload.repository.owner.login,
            repo: checkRunRequestedActionPayload.repository.name,
            requested_action_identifier: PRCheckAction.ReRun,
        };
        const createCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 21439086478,
                    status: 'queued',
                    details_url: ''
                },
                status: 201,
            }
        });
        const reRunWorkflowMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 21439086478,
                    status: 'queued',
                    details_url: ''
                },
                status: 201,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    create: createCheckMock,
                },
                actions: {
                    reRunWorkflow: reRunWorkflowMock
                }
            }
        };
        // @ts-ignore
        await checks.triggerReRunPRCheck(octokit, reRunPayload);
        expect(findMock).toHaveBeenCalledWith({
            pr_check_id: reRunPayload.check_run_id,
            pr_conclusion: expect.objectContaining({
                "__query": expect.anything(),
                "__special": {
                    query: null,
                    type: "not",
                }
            })
        });
        expect(findAllMock).toHaveBeenCalled();
        expect(updateMock).toHaveBeenCalledWith({
            workflow_run_id: 5,
        }, {
            workflow_job_id: null,
            conclusion: null,
            pr_conclusion: null,
        });
        expect(createCheckMock).toHaveBeenCalledWith({
            head_sha: '1234567890',
            name: 'pr-status',
            owner: checkRunRequestedActionPayload.repository.owner.login,
            repo: checkRunRequestedActionPayload.repository.name,
            status: 'queued',
            started_at: expect.anything(),
            output: {
                title: "Workflows re-run in progress",
                summary: "All workflows that belong to this check are re-run",
            },
            actions: [{
                description: "Sync current workflow status",
                identifier: "sync-status",
                label: "Sync status",
            }]
        });
        expect(updateMock).toHaveBeenCalledWith({
            pr_check_id: reRunPayload.check_run_id,
        }, {
            pr_check_id: 21439086478,
            pr_conclusion: null,
        });
        expect(reRunWorkflowMock).toHaveBeenCalledWith({
            owner: checkRunRequestedActionPayload.repository.owner.login,
            repo: checkRunRequestedActionPayload.repository.name,
            run_id: 5,
        });
    });

    describe('when GitHub refuses the re-run', () => {
        const reRunPayload = (): ReRunPayload => ({
            check_run_id: checkRunRequestedActionPayload.check_run.id,
            owner: checkRunRequestedActionPayload.repository.owner.login,
            repo: checkRunRequestedActionPayload.repository.name,
            requested_action_identifier: PRCheckAction.ReRun,
        });
        const octokitWith = (reRunWorkflow: ReturnType<typeof vi.fn>) => ({
            rest: {
                checks: {create: vi.fn().mockResolvedValue({data: {id: 21439086478, status: 'queued', details_url: ''}, status: 201})},
                actions: {reRunWorkflow},
            },
        });
        const httpError = (status: number, message: string) => Object.assign(new Error(message), {status, name: "HttpError"});

        it('should only warn when the workflow is already running', async () => {
            const reRunWorkflowMock = vi.fn().mockRejectedValue(httpError(403, "This workflow is already running - https://docs.github.com/rest/actions/workflow-runs#re-run-a-workflow"));
            // @ts-ignore
            await checks.triggerReRunPRCheck(octokitWith(reRunWorkflowMock), reRunPayload());
            expect(reRunWorkflowMock).toHaveBeenCalledWith(expect.objectContaining({run_id: 5}));
            expect(logMock.error).not.toHaveBeenCalled();
            expect(logMock.warn).toHaveBeenCalledWith(expect.stringMatching(/^Workflow run .* with id 5 for .* is already running; its result will update the check$/));
        });

        it('should still log an error for any other failure', async () => {
            const reRunWorkflowMock = vi.fn().mockRejectedValue(httpError(403, "Resource not accessible by integration"));
            // @ts-ignore
            await checks.triggerReRunPRCheck(octokitWith(reRunWorkflowMock), reRunPayload());
            expect(logMock.error).toHaveBeenCalledWith(expect.any(Error), expect.stringContaining("Failed to re-run workflow"));
        });
    });

    it('should trigger re-run of only failed workflows, when re-run-failed button clicked', async () => {
        const reRunPayload: ReRunPayload = {
            check_run_id: checkRunRequestedActionPayload.check_run.id,
            owner: checkRunRequestedActionPayload.repository.owner.login,
            repo: checkRunRequestedActionPayload.repository.name,
            requested_action_identifier: PRCheckAction.ReRunFailed,
        };
        const createCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 21439086479,
                    status: 'queued',
                    details_url: ''
                },
                status: 201,
            }
        });
        const reRunWorkflowMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 21439086478,
                    status: 'queued',
                    details_url: ''
                },
                status: 201,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    create: createCheckMock,
                },
                actions: {
                    reRunWorkflow: reRunWorkflowMock
                }
            }
        };
        // @ts-ignore
        await checks.triggerReRunPRCheck(octokit, reRunPayload);
        expect(findMock).toHaveBeenCalledWith({
            conclusion: expect.objectContaining({
                "__query": expect.anything(),
                "__special": undefined
            }),
            pr_check_id: reRunPayload.check_run_id,
            pr_conclusion: expect.objectContaining({
                "__query": expect.anything(),
                "__special": {
                    query: null,
                    type: "not",
                }
            })
        });
        expect(findAllMock).toHaveBeenCalled();
        expect(updateMock).toHaveBeenCalledWith({
            workflow_run_id: 5,
        }, {
            workflow_job_id: null,
            conclusion: null,
            pr_conclusion: null,
        });
        expect(createCheckMock).toHaveBeenCalledWith({
            head_sha: '1234567890',
            name: 'pr-status',
            owner: checkRunRequestedActionPayload.repository.owner.login,
            repo: checkRunRequestedActionPayload.repository.name,
            status: 'queued',
            started_at: expect.anything(),
            output: {
                title: "Workflows re-run in progress",
                summary: "All workflows that belong to this check are re-run",
            },
            actions: [{
                description: "Sync current workflow status",
                identifier: "sync-status",
                label: "Sync status",
            }]
        });
        expect(updateMock).toHaveBeenCalledWith({
            pr_check_id: reRunPayload.check_run_id,
        }, {
            pr_check_id: 21439086479,
            pr_conclusion: null,
        });
        expect(reRunWorkflowMock).toHaveBeenCalledWith({
            owner: checkRunRequestedActionPayload.repository.owner.login,
            repo: checkRunRequestedActionPayload.repository.name,
            run_id: 5,
        });
    });

    it('should trigger re-run of all workflows, when re-all link clicked', async () => {
        const createCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 21439086478,
                    status: 'queued',
                    details_url: ''
                },
                status: 201,
            }
        });
        const reRunWorkflowMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 21439086478,
                    status: 'queued',
                    details_url: ''
                },
                status: 201,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    create: createCheckMock,
                },
                actions: {
                    reRunWorkflow: reRunWorkflowMock
                }
            }
        };
        // @ts-ignore
        await checks.triggerReRunWorkflowRunCheck(octokit, checkRunReRequestedPayload);
        expect(findOneMock).toHaveBeenCalledWith({
            check_run_id: checkRunReRequestedPayload.check_run.id,
            pr_conclusion: expect.objectContaining({
                "__query": expect.anything(),
                "__special": {
                    query: null,
                    type: "not",
                }
            })
        });
        expect(updateMock).toHaveBeenCalledWith({
            workflow_run_id: 5,
        }, {
            workflow_job_id: null,
            conclusion: null,
            pr_conclusion: null,
        });
        expect(createCheckMock).toHaveBeenCalledWith({
            head_sha: '1234567890',
            name: 'pr-status',
            owner: checkRunRequestedActionPayload.repository.owner.login,
            repo: checkRunRequestedActionPayload.repository.name,
            status: 'queued',
            started_at: expect.anything(),
            output: {
                title: "Workflows re-run in progress",
                summary: "All workflows that belong to this check are re-run",
            },
            actions: [{
                description: "Sync current workflow status",
                identifier: "sync-status",
                label: "Sync status",
            }]
        });
        expect(updateMock).toHaveBeenCalledWith({
            pr_check_id: 3,
        }, {
            pr_check_id: 21439086478,
            pr_conclusion: null,
        });
        expect(reRunWorkflowMock).toHaveBeenCalledWith({
            owner: checkRunRequestedActionPayload.repository.owner.login,
            repo: checkRunRequestedActionPayload.repository.name,
            run_id: 5,
        });
    });

    it('update pr-close check when PR closed hook triggered', async () => {
        const prCheck = {
            checkRunId: 4,
            checkName: PRCheckName.PRClose,
            checkRunUrl: 'https://github.com/mdolinin/mono-repo-example/pull/27/checks?check_run_id=4',
            hookType: 'onPullRequestClose'
        }
        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: prCheck.checkRunId,
                },
                status: 201,
            }
        });
        const downloadJobLogsForWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: 'logs',
                status: 200,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                },
                actions: {
                    downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunMock
                }
            }
        }
        // @ts-ignore
        const checkRunUrl = await checks.updatePRCheckForTriggeredPipelines(octokit, pullRequestOpenedPayload.pull_request, prCheck);
        expect(checkRunUrl).toBe(prCheck.checkRunUrl);
        expect(findMock).toHaveBeenCalledWith({
            pr_number: pullRequestOpenedPayload.pull_request.number,
            pr_check_id: prCheck.checkRunId,
            hook: 'onPullRequestClose'
        });
        expect(findAllMock).toHaveBeenCalled();
        expect(updateCheckMock).toHaveBeenCalledTimes(1);
        expect(downloadJobLogsForWorkflowRunMock).toHaveBeenCalledTimes(1);
        expect(updateMock).toHaveBeenCalledTimes(0);
    });

    it('update pr-slash-command check when slash command hook triggered', async () => {
        const prCheck = {
            checkRunId: 5,
            checkName: PRCheckName.PRSlashCommand,
            checkRunUrl: 'https://github.com/mdolinin/mono-repo-example/pull/27/checks?check_run_id=5',
            hookType: 'onSlashCommand'
        }
        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: prCheck.checkRunId,
                },
                status: 201,
            }
        });
        const downloadJobLogsForWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: 'logs',
                status: 200,
            }
        });
        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock
                },
                actions: {
                    downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunMock
                }
            }
        }
        // @ts-ignore
        const checkRunUrl = await checks.updatePRCheckForTriggeredPipelines(octokit, pullRequestOpenedPayload.pull_request, prCheck);
        expect(checkRunUrl).toBe(prCheck.checkRunUrl);
        expect(findMock).toHaveBeenCalledWith({
            pr_number: pullRequestOpenedPayload.pull_request.number,
            pr_check_id: prCheck.checkRunId,
            hook: 'onSlashCommand'
        });
        expect(findAllMock).toHaveBeenCalled();
        expect(updateCheckMock).toHaveBeenCalledTimes(1);
        expect(downloadJobLogsForWorkflowRunMock).toHaveBeenCalledTimes(1);
        expect(updateMock).toHaveBeenCalledTimes(0);
    });

    it('should update PR check status based on current aggregated workflow run statuses', async () => {
        const syncStatusPayload: SyncStatusPayload = {
            check_run_id: 1,
            owner: 'mdolinin',
            repo: 'mono-repo-example',
        };

        const getWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    status: 'completed',
                    conclusion: 'success',
                },
                status: 200,
            }
        });

        const updateCheckMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    id: 1,
                    status: 'completed',
                    conclusion: 'success',
                    details_url: ''
                },
                status: 200,
            }
        });

        const downloadJobLogsForWorkflowRunMock = vi.fn().mockImplementation(() => {
            return {
                data: 'logs',
                status: 200,
            }
        });

        const octokit = {
            rest: {
                checks: {
                    update: updateCheckMock,
                },
                actions: {
                    getWorkflowRun: getWorkflowRunMock,
                    downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunMock
                }
            }
        };

        // @ts-ignore
        await checks.syncPRCheckStatus(octokit, syncStatusPayload);
        // Find all workflow runs associated with this check
        expect(findMock).toHaveBeenCalledWith({
            pr_check_id: syncStatusPayload.check_run_id,
        });
        // For each workflow run, get its status
        expect(getWorkflowRunMock).toHaveBeenCalledWith({
            owner: syncStatusPayload.owner,
            repo: syncStatusPayload.repo,
            run_id: 5,
        });
        // For each workflow run, download its logs
        expect(downloadJobLogsForWorkflowRunMock).toHaveBeenCalledTimes(1);
        // For each workflow run, update its status in GitHub
        expect(updateCheckMock).toHaveBeenCalledWith({
            owner: 'mdolinin',
            repo: 'mono-repo-example',
            check_run_id: 6,
            status: 'completed',
            conclusion: 'success',
            completed_at: expect.anything(),
            output: {
                title: 'Workflow run completed',
                summary: expect.anything()
            },
        });
        // For each workflow run, update its status in database
        expect(updateMock).toHaveBeenCalledWith({
            pipeline_run_name: 'gha-checks-1234567890',
            repo_full_name: 'test/repo',
            check_run_id: 6,
        }, {
            status: 'completed',
            conclusion: 'success',
        });
        expect(updateMock).toHaveBeenCalledTimes(1);
        // Refresh workflow runs data after updates
        expect(findAllMock).toHaveBeenCalledTimes(2);
        // Update PR check status in GitHub
        expect(updateCheckMock).toHaveBeenCalledWith({
            owner: 'mdolinin',
            repo: 'mono-repo-example',
            check_run_id: 1,
            status: 'completed',
            conclusion: 'success',
            completed_at: expect.anything(),
            output: {
                title: 'All workflow runs completed',
                summary: expect.anything()
            },
            actions: [
                {
                    description: "Re-run all workflows",
                    identifier: "re-run",
                    label: "Re-run",
                },
                {
                    description: "Sync current workflow status",
                    identifier: "sync-status",
                    label: "Sync status",
                }
            ]
        });
    });

    it.each([0, 1, 10, 300, 1000])('github check summary for \'%s\' workflow runs should not go over limit', async (numberOfWorkflowRuns) => {
        const veryLongString = "😀".repeat(GITHUB_CHECK_BYTESIZE_LIMIT + 1000);
        const octokit = {
            rest: {
                actions: {
                    downloadJobLogsForWorkflowRun: vi.fn().mockImplementation(() => {
                        return {
                            data: veryLongString
                        }
                    })
                }
            }
        }
        const randomWorkflowRuns = (amount: number) => Array.from({length: amount}, () => {
            return {
                status: "completed",
                conclusion: "success",
                workflow_job_id: 1,
                workflow_run_url: `https://github.com/mdolinin/mono-repo-example/actions/runs/${Math.floor(Math.random() * 10000000000)}`,
                workflow_run_inputs: {"PIPELINE_NAME": "namespace1-module1-hook1"}
            }
        });
        // @ts-ignore
        const summary = await checks.formatGHCheckSummaryAll(octokit, "test_owner", "test_repo", randomWorkflowRuns(numberOfWorkflowRuns), "completed");
        const summaryBytes = new TextEncoder().encode(summary);
        expect(summaryBytes.length).toBeLessThanOrEqual(GITHUB_CHECK_BYTESIZE_LIMIT);
    });

    it('should find pr-status check id by commit sha', async () => {
        const listForRefMock = vi.fn().mockImplementation(() => {
            return {
                data: {
                    check_runs: [
                        {
                            id: 1234567890,
                            name: 'pr-status',
                        }
                    ]
                }
            }
        });
        const commitSha = 'a5ede490bb1594ebb28abb77f6d10cf74dbf6513';
        const owner = 'mdolinin';
        const repo = 'mono-repo-example';
        const octokit = {
            rest: {
                checks: {
                    listForRef: listForRefMock,
                }
            },
            paginate: vi.fn().mockImplementation((fn: any, args: any) => {
                return fn(args).data.check_runs;
            })
        }
        // @ts-ignore
        const prStatusCheckId = await checks.findPRStatusCheckIdForCommit(octokit, owner, repo, commitSha);
        expect(prStatusCheckId).toEqual(1234567890);
        expect(listForRefMock).toHaveBeenCalledWith({
            owner: owner,
            repo: repo,
            ref: commitSha,
        });
    });

    describe('sync status for a run that never got its check (queued event missed)', () => {
        const runWithoutCheck = (overrides: object = {}) => ({
            ...findAllSuccess()[0],
            status: 'queued',
            conclusion: null,
            check_run_id: null,
            workflow_job_id: null,
            ...overrides
        });
        const makeOctokit = (runStatus: string, runConclusion: string | null) => ({
            rest: {
                checks: {
                    create: vi.fn().mockResolvedValue({data: {id: 77, status: 'queued', details_url: 'https://github.com/mdolinin/mono-repo-example/actions/runs/5'}}),
                    update: vi.fn().mockResolvedValue({data: {}}),
                    get: vi.fn().mockResolvedValue({data: {output: {}}}),
                },
                actions: {
                    getWorkflowRun: vi.fn().mockResolvedValue({data: {status: runStatus, conclusion: runConclusion}}),
                    listJobsForWorkflowRun: vi.fn().mockResolvedValue({data: {jobs: [{id: 88}]}}),
                    downloadJobLogsForWorkflowRun: vi.fn().mockResolvedValue({data: 'logs'}),
                }
            }
        });
        const sync = {owner: 'mdolinin', repo: 'mono-repo-example', check_run_id: 4};

        afterEach(() => {
            findAllMock = findAllSuccess;
        });

        it('creates, binds and completes the check of a finished run', async () => {
            findAllMock = vi.fn().mockImplementation(() => [runWithoutCheck()]);
            const octokit = makeOctokit('completed', 'success');
            // @ts-ignore
            await checks.syncPRCheckStatus(octokit, sync);
            expect(octokit.rest.actions.listJobsForWorkflowRun).toHaveBeenCalledWith({owner: 'mdolinin', repo: 'mono-repo-example', run_id: 5});
            expect(octokit.rest.checks.create).toHaveBeenCalledWith(expect.objectContaining({
                owner: 'mdolinin',
                repo: 'mono-repo-example',
                name: 'gha-checks',
                head_sha: '1234567890',
                details_url: 'https://github.com/mdolinin/mono-repo-example/actions/runs/5',
                status: 'queued',
            }));
            expect(updateMock).toHaveBeenCalledWith({id: 1}, expect.objectContaining({
                workflow_run_id: 5,
                workflow_job_id: 88,
                check_run_id: 77,
            }));
            expect(octokit.rest.checks.update).toHaveBeenCalledWith(expect.objectContaining({
                check_run_id: 77,
                status: 'completed',
                conclusion: 'success',
            }));
            expect(logMock.warn).toHaveBeenCalledWith(expect.stringContaining("has no check (queued event missed); creating it on sync"));
        });

        it('keeps a known job id and does not list jobs', async () => {
            findAllMock = vi.fn().mockImplementation(() => [runWithoutCheck({workflow_job_id: 99})]);
            const octokit = makeOctokit('completed', 'success');
            // @ts-ignore
            await checks.syncPRCheckStatus(octokit, sync);
            expect(octokit.rest.actions.listJobsForWorkflowRun).not.toHaveBeenCalled();
            expect(updateMock).toHaveBeenCalledWith({id: 1}, expect.objectContaining({workflow_job_id: 99, check_run_id: 77}));
        });

        it('does not create a check for a run that is still in progress', async () => {
            findAllMock = vi.fn().mockImplementation(() => [runWithoutCheck()]);
            const octokit = makeOctokit('in_progress', null);
            // @ts-ignore
            await checks.syncPRCheckStatus(octokit, sync);
            expect(octokit.rest.checks.create).not.toHaveBeenCalled();
            expect(logMock.warn).toHaveBeenCalledWith(expect.stringContaining("Check run id is not exist"));
        });
    });

    describe('job log download', () => {
        const octokitWithLogError = (status: number) => ({
            rest: {
                actions: {
                    downloadJobLogsForWorkflowRun: vi.fn().mockRejectedValue(Object.assign(new Error("Unknown error"), {status}))
                }
            }
        });

        it('logs a 404 (log not uploaded yet) at info, not warn', async () => {
            // @ts-ignore
            const log = await checks.getWorkflowJobLog(octokitWithLogError(404), "mdolinin", "mono-repo-example", 42, 1000);
            expect(log).toBeNull();
            expect(logMock.warn).not.toHaveBeenCalled();
            expect(logMock.info).toHaveBeenCalledWith(expect.stringContaining("Log for workflow job 42 is not available yet"));
        });

        it('still warns on any other error', async () => {
            // @ts-ignore
            const log = await checks.getWorkflowJobLog(octokitWithLogError(500), "mdolinin", "mono-repo-example", 42, 1000);
            expect(log).toBeNull();
            expect(logMock.warn).toHaveBeenCalledWith({err: expect.anything()}, "Failed to get workflow job log for 42");
        });
    });

    describe('when the same hook is triggered twice for the same head sha (e.g. repeated slash command)', () => {
        const pipelineRunName = workflowJobQueuedPayload.workflow_job.name;
        const repoFullName = "mdolinin/mono-repo-example";
        const baseRow = {
            name: 'domain-a-example-b-build',
            head_sha: 'b2a4cf69f2f60bc8d91cd23dcd80bf571736dee8',
            merge_commit_sha: 'b2a4cf69f2f60bc8d91cd23dcd80bf571736dee8',
            pipeline_run_name: pipelineRunName,
            workflow_run_inputs: {},
            pr_number: 1,
            hook: 'onSlashCommand',
            pr_check_id: 3,
            repo_full_name: repoFullName,
        };
        // first trigger: already bound to its GitHub run; second trigger: inserted, not yet bound
        const earlierRun = {...baseRow, id: 38, workflow_run_id: 1111, check_run_id: 20, status: 'completed'};
        const laterRun = {...baseRow, id: 39, workflow_run_id: null, check_run_id: null, status: null};

        // Behaves like pg-typed on a table holding both rows: findOne throws on multiple matches.
        const matches = (query: any) => [earlierRun, laterRun].filter(row =>
            Object.entries(query).every(([k, v]) => (row as any)[k] === v));
        const useDuplicateRowsTable = () => {
            findOneMock.mockImplementation((query: any) => {
                const rows = matches(query);
                if (rows.length > 1) {
                    throw new Error("More than one row matched this query on gha_workflow_runs but we only expected one.");
                }
                return rows[0] ?? null;
            });
            findFirstMock.mockImplementation((query: any) => matches(query).sort((a, b) => b.id - a.id)[0] ?? null);
        };

        afterEach(() => {
            findOneMock.mockImplementation(defaultFindOne);
            findFirstMock.mockImplementation((query) => findOneMock(query));
        });

        it('should bind the queued event to the newest not-yet-bound run, updating it by id', async () => {
            useDuplicateRowsTable();
            const createCheckMock = vi.fn().mockResolvedValue({data: {id: 21, status: 'queued', details_url: 'url'}});
            const octokit = {rest: {checks: {create: createCheckMock}}};
            const newRunId = workflowJobQueuedPayload.workflow_job.run_id;
            // @ts-ignore
            await checks.updateWorkflowRunCheckQueued(octokit, workflowJobQueuedPayload);
            expect(logMock.error).not.toHaveBeenCalled();
            expect(createCheckMock).toHaveBeenCalledTimes(1);
            expect(updateMock).toHaveBeenCalledWith({id: laterRun.id}, {
                workflow_run_id: newRunId,
                workflow_job_id: workflowJobQueuedPayload.workflow_job.id,
                status: 'queued',
                check_run_id: 21,
                workflow_run_url: 'url'
            });
        });

        it('should keep updating the earlier run by its run id, even when a newer unbound duplicate exists', async () => {
            useDuplicateRowsTable();
            const updateCheckMock = vi.fn().mockResolvedValue({data: {id: earlierRun.check_run_id, status: 'in_progress'}});
            const octokit = {rest: {checks: {update: updateCheckMock}}};
            const payload = {
                ...workflowJobInProgressPayload,
                workflow_job: {...workflowJobInProgressPayload.workflow_job, run_id: earlierRun.workflow_run_id},
            };
            // @ts-ignore
            await checks.updateWorkflowRunCheckInProgress(octokit, payload);
            expect(logMock.error).not.toHaveBeenCalled();
            expect(updateCheckMock).toHaveBeenCalledWith(expect.objectContaining({check_run_id: earlierRun.check_run_id}));
        });
    });
    describe('push-status', () => {
        const pushTarget = {
            number: null,
            head: {sha: 'abc123'},
            base: {repo: {name: 'mono-repo-example', owner: {login: 'mdolinin'}}},
        };

        it('createPRCheck for push names check push-status on merge sha', async () => {
            const createCheckMock = vi.fn().mockResolvedValue({data: {id: 77}});
            const octokit = {rest: {checks: {create: createCheckMock}}};
            // @ts-ignore
            const checkRun = await checks.createPRCheck(octokit, pushTarget, 'onBranchMerge', 'abc123', 'push');
            expect(createCheckMock).toHaveBeenCalledWith(expect.objectContaining({
                name: 'push-status',
                head_sha: 'abc123',
            }));
            expect(checkRun.checkName).toBe(PRCheckName.PushStatus);
            expect(checkRun.checkRunUrl).toBe('https://github.com/mdolinin/mono-repo-example/runs/77');
            expect(checkRun.checkRunUrl).not.toContain('/pull/');
        });

        it('createPRCheck logs the same target label when creating and after creating or failing', async () => {
            const target = {...pushTarget, head: {sha: 'head456'}};
            for (const create of [vi.fn().mockResolvedValue({data: {id: 77}}), vi.fn().mockRejectedValue(new Error('boom'))]) {
                logMock.info.mockClear();
                logMock.error.mockClear();
                // @ts-ignore
                await checks.createPRCheck({rest: {checks: {create}}}, target, 'onBranchMerge', 'abc123', 'push');
                const lines = [...logMock.info.mock.calls.map(c => String(c[0])), ...logMock.error.mock.calls.map(c => String(c[1]))];
                expect(lines).toHaveLength(2);
                for (const line of lines) {
                    expect(line).toContain('push abc123');
                    expect(line).not.toContain('head456');
                }
            }
        });

        it('createPRCheck for push without a created check falls back to commits url', async () => {
            const createCheckMock = vi.fn().mockRejectedValue(new Error('boom'));
            const octokit = {rest: {checks: {create: createCheckMock}}};
            // @ts-ignore
            const checkRun = await checks.createPRCheck(octokit, pushTarget, 'onBranchMerge', 'abc123', 'push');
            expect(checkRun.checkRunUrl).toBe('https://github.com/mdolinin/mono-repo-example/commits');
        });

        it('updatePRStatusCheckCompleted completes push run without PR comment', async () => {
            findOneMock.mockImplementation((query: any) => ({
                ...defaultFindOne(query), pr_number: null, trigger_event: 'push', hook: 'onBranchMerge',
            }));
            findFirstMock.mockImplementation((query) => findOneMock(query));
            findAllMock = vi.fn().mockImplementation(() => [{
                id: 1, name: 'gha-checks-1234567890', head_sha: 'abc123', merge_commit_sha: 'abc123',
                pipeline_run_name: 'gha-checks-1234567890', workflow_run_inputs: {}, pr_number: null,
                trigger_event: 'push', hook: 'onBranchMerge', status: 'completed', pr_check_id: 3,
                conclusion: 'failure', workflow_run_id: 5, check_run_id: 6, repo_full_name: 'test/repo'
            }]);
            try {
                const updateCheckMock = vi.fn().mockResolvedValue({data: {id: 3}});
                const createCommentMock = vi.fn();
                const octokit = {
                    rest: {
                        checks: {update: updateCheckMock},
                        issues: {createComment: createCommentMock},
                        actions: {downloadJobLogsForWorkflowRun: vi.fn().mockResolvedValue({data: 'logs', status: 200})},
                    }
                };
                // @ts-ignore
                await checks.updatePRStatusCheckCompleted(octokit, workflowJobCompletedPayload);
                expect(findMock).toHaveBeenCalledWith({pr_check_id: 3});
                expect(updateCheckMock).toHaveBeenCalledWith(expect.objectContaining({
                    check_run_id: 3, status: 'completed', conclusion: 'failure',
                }));
                expect(createCommentMock).not.toHaveBeenCalled();
            } finally {
                findAllMock = findAllSuccess;
                findOneMock.mockImplementation(defaultFindOne);
            }
        });

        it('reCreatePrCheck for push run recreates push-status on merge sha', async () => {
            const pushRun = {
                id: 1, name: 'n', head_sha: 'abc123', merge_commit_sha: 'abc123', pipeline_run_name: 'p',
                workflow_run_inputs: {}, pr_number: null, trigger_event: 'push', hook: 'onBranchMerge',
                status: 'completed', pr_check_id: 4, conclusion: 'failure', pr_conclusion: 'failure',
                workflow_run_id: 5, check_run_id: 6, repo_full_name: 'test/repo'
            };
            findAllMock = vi.fn().mockImplementation(() => [pushRun]);
            try {
                const createCheckMock = vi.fn().mockResolvedValue({data: {id: 99}});
                const octokit = {
                    rest: {
                        checks: {create: createCheckMock},
                        actions: {reRunWorkflow: vi.fn().mockResolvedValue({status: 201})},
                    }
                };
                const reRunPayload: ReRunPayload = {
                    check_run_id: 4, owner: 'mdolinin', repo: 'mono-repo-example',
                    requested_action_identifier: PRCheckAction.ReRun,
                };
                // @ts-ignore
                await checks.triggerReRunPRCheck(octokit, reRunPayload);
                expect(createCheckMock).toHaveBeenCalledWith(expect.objectContaining({
                    name: 'push-status', head_sha: 'abc123', status: 'queued',
                }));
                expect(updateMock).toHaveBeenCalledWith({pr_check_id: 4}, {pr_check_id: 99, pr_conclusion: null});
            } finally {
                findAllMock = findAllSuccess;
            }
        });

        it('errored workflow check for push has runs URL', async () => {
            const createCheckMock = vi.fn().mockResolvedValue({data: {id: 55, status: 'completed'}});
            const octokit = {rest: {checks: {create: createCheckMock}}};
            const erroredWorkflow: TriggeredWorkflow = {
                name: 'namespace1-module1-hook1-abc123',
                inputs: {PIPELINE_NAME: 'namespace1-module1-hook1'},
                error: 'ref is not exist'
            };
            // @ts-ignore
            await checks.createWorkflowRunCheckErrored(octokit, pushTarget, 'onBranchMerge', 'abc123', erroredWorkflow);
            expect(createCheckMock).toHaveBeenCalledWith(expect.objectContaining({head_sha: 'abc123'}));
            expect(updateMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
                check_run_id: 55,
                workflow_run_url: 'https://github.com/mdolinin/mono-repo-example/runs/55',
            }));
        });

        it('draft push run maps to push-status (draft)', async () => {
            const createCheckMock = vi.fn().mockResolvedValue({data: {id: 78}});
            const octokit = {rest: {checks: {create: createCheckMock}}};
            // @ts-ignore
            const draft = await checks.createPRCheck(octokit, pushTarget, 'onPush', 'abc123', 'push', 'draft', 'fired: hook1');
            expect(createCheckMock).toHaveBeenLastCalledWith(expect.objectContaining({
                name: 'push-status (draft)',
                head_sha: 'abc123',
                output: expect.objectContaining({text: 'fired: hook1'}),
            }));
            expect(draft.checkName).toBe(PRCheckName.PushStatusDraft);
            // @ts-ignore
            const trusted = await checks.createPRCheck(octokit, {...pushTarget, head: {sha: 'other'}}, 'onPush', 'abc123', 'push');
            expect(createCheckMock).toHaveBeenLastCalledWith(expect.objectContaining({name: 'push-status', head_sha: 'abc123'}));
            expect(createCheckMock.mock.calls[1][0].output).not.toHaveProperty('text');
            expect(trusted.checkName).toBe(PRCheckName.PushStatus);
        });

        it('re-run of a draft check re-creates push-status (draft), never push-status', async () => {
            const draftRun = {
                id: 1, name: 'n', head_sha: 'abc123', merge_commit_sha: 'abc123', pipeline_run_name: 'p',
                workflow_run_inputs: {}, pr_number: null, trigger_event: 'push', hook: 'onPush', hook_config: 'draft',
                status: 'completed', pr_check_id: 4, conclusion: 'failure', pr_conclusion: 'failure',
                workflow_run_id: 5, check_run_id: 6, repo_full_name: 'test/repo'
            };
            findAllMock = vi.fn().mockImplementation(() => [draftRun]);
            try {
                const createCheckMock = vi.fn().mockResolvedValue({data: {id: 99}});
                const getCheckMock = vi.fn().mockResolvedValue({data: {output: {text: 'fired: hook1'}}});
                const octokit = {
                    rest: {
                        checks: {create: createCheckMock, get: getCheckMock},
                        actions: {reRunWorkflow: vi.fn().mockResolvedValue({status: 201})},
                    }
                };
                for (const requested_action_identifier of [PRCheckAction.ReRun, PRCheckAction.ReRunFailed]) {
                    // @ts-ignore
                    await checks.triggerReRunPRCheck(octokit, {
                        check_run_id: 4, owner: 'mdolinin', repo: 'mono-repo-example', requested_action_identifier,
                    });
                }
                expect(createCheckMock).toHaveBeenCalledTimes(2);
                for (const [params] of createCheckMock.mock.calls) {
                    expect(params.name).toBe('push-status (draft)');
                    expect(params.head_sha).toBe('abc123');
                    expect(params.output.text).toBe('fired: hook1');
                }
                expect(getCheckMock).toHaveBeenCalledWith(expect.objectContaining({check_run_id: 4}));
            } finally {
                findAllMock = findAllSuccess;
            }
        });

        it('re-run of a single draft workflow check re-creates push-status (draft)', async () => {
            findOneMock.mockImplementation((query: any) => ({
                ...defaultFindOne(query), pr_number: null, trigger_event: 'push', hook: 'onPush', hook_config: 'draft',
                pr_check_id: 4, pr_conclusion: 'failure',
            }));
            try {
                const createCheckMock = vi.fn().mockResolvedValue({data: {id: 99}});
                const octokit = {
                    rest: {
                        checks: {create: createCheckMock, get: vi.fn().mockResolvedValue({data: {output: {}}})},
                        actions: {reRunWorkflow: vi.fn().mockResolvedValue({status: 201})},
                    }
                };
                // @ts-ignore
                await checks.triggerReRunWorkflowRunCheck(octokit, checkRunReRequestedPayload);
                expect(createCheckMock).toHaveBeenCalledTimes(1);
                expect(createCheckMock.mock.calls[0][0].name).toBe('push-status (draft)');
            } finally {
                findOneMock.mockImplementation(defaultFindOne);
            }
        });

        describe('output.text of onPush checks', () => {
            const onPushRun = (hook_config: string) => ({
                id: 1, name: 'gha-checks-1234567890', head_sha: 'abc123', merge_commit_sha: 'abc123',
                pipeline_run_name: 'gha-checks-1234567890', workflow_run_inputs: {}, pr_number: null,
                trigger_event: 'push', hook: 'onPush', hook_config, status: 'completed', pr_check_id: 3,
                conclusion: 'success', workflow_run_id: 5, check_run_id: 6, repo_full_name: 'test/repo'
            });
            const setRuns = (hook_config: string) => {
                findOneMock.mockImplementation((query: any) => ({...defaultFindOne(query), ...onPushRun(hook_config)}));
                findAllMock = vi.fn().mockImplementation(() => [onPushRun(hook_config)]);
            };
            const makeOctokit = (get: any) => ({
                rest: {
                    checks: {update: vi.fn().mockResolvedValue({data: {id: 3}}), get},
                    issues: {createComment: vi.fn()},
                    actions: {downloadJobLogsForWorkflowRun: vi.fn().mockResolvedValue({data: 'logs', status: 200})},
                }
            });
            afterEach(() => {
                findAllMock = findAllSuccess;
                findOneMock.mockImplementation(defaultFindOne);
            });

            it('workflow_job update keeps output.text', async () => {
                setRuns('draft');
                const get = vi.fn().mockResolvedValue({data: {output: {text: 'fired: hook1 (pusher agent-bot)'}}});
                const octokit = makeOctokit(get);
                // @ts-ignore
                await checks.updatePRStatusCheckCompleted(octokit, workflowJobCompletedPayload);
                expect(get).toHaveBeenCalledWith(expect.objectContaining({check_run_id: 3}));
                expect(octokit.rest.checks.update).toHaveBeenCalledWith(expect.objectContaining({
                    check_run_id: 3,
                    status: 'completed',
                    output: expect.objectContaining({
                        title: 'All workflow runs completed',
                        text: 'fired: hook1 (pusher agent-bot)',
                    }),
                }));
            });

            it('in-progress and sync updates keep output.text', async () => {
                setRuns('trusted');
                const get = vi.fn().mockResolvedValue({data: {output: {text: 'reasons'}}});
                const octokit = makeOctokit(get);
                // @ts-ignore
                await checks.updatePRStatusCheckInProgress(octokit, workflowJobInProgressPayload);
                // @ts-ignore
                octokit.rest.actions.getWorkflowRun = vi.fn().mockResolvedValue({data: {status: 'completed', conclusion: 'success'}});
                // @ts-ignore
                await checks.syncPRCheckStatus(octokit, {owner: 'mdolinin', repo: 'mono-repo-example', check_run_id: 3});
                const prCheckUpdates = octokit.rest.checks.update.mock.calls.map(c => c[0]).filter(p => p.check_run_id === 3);
                expect(prCheckUpdates).toHaveLength(2);
                for (const params of prCheckUpdates) {
                    expect(params.output.text).toBe('reasons');
                }
            });

            it('updates without text when reading the check fails', async () => {
                setRuns('draft');
                const get = vi.fn().mockRejectedValue(new Error('boom'));
                const octokit = makeOctokit(get);
                // @ts-ignore
                await checks.updatePRStatusCheckCompleted(octokit, workflowJobCompletedPayload);
                expect(octokit.rest.checks.update).toHaveBeenCalledTimes(1);
                expect(octokit.rest.checks.update.mock.calls[0][0].output).not.toHaveProperty('text');
                expect(logMock.warn).toHaveBeenCalled();
            });

            it('PR checks are updated without reading the check', async () => {
                const get = vi.fn();
                const octokit = makeOctokit(get);
                // @ts-ignore
                await checks.updatePRStatusCheckInProgress(octokit, workflowJobInProgressPayload);
                // @ts-ignore
                await checks.updatePRStatusCheckCompleted(octokit, workflowJobCompletedPayload);
                expect(octokit.rest.checks.update).toHaveBeenCalled();
                expect(get).not.toHaveBeenCalled();
            });

            it('updates right after creation re-send the details text without reading the check', async () => {
                setRuns('draft');
                const get = vi.fn();
                const octokit = makeOctokit(get);
                const prCheck = {checkRunId: 3, checkName: 'push-status (draft)', checkRunUrl: 'u', hookType: 'onPush', detailsText: 'reasons'};
                // @ts-ignore
                await checks.updatePRCheckForTriggeredPipelines(octokit, pushTarget, prCheck);
                // @ts-ignore
                await checks.updatePRCheckNoPipelinesTriggered(octokit, pushTarget, prCheck);
                // @ts-ignore
                await checks.updatePRCheckForAllErroredPipelines(octokit, pushTarget, prCheck, [{name: 'n-abc123', inputs: {}, error: 'e'}]);
                // @ts-ignore
                await checks.updatePRCheckWithAnnotations(octokit, pushTarget, prCheck, []);
                const calls = octokit.rest.checks.update.mock.calls.map(c => c[0]);
                expect(calls).toHaveLength(4);
                for (const params of calls) {
                    expect(params.output.text).toBe('reasons');
                }
                expect(get).not.toHaveBeenCalled();
            });
        });

        it('updatePRCheckNoPipelinesTriggered uses the summary override', async () => {
            const updateCheckMock = vi.fn().mockResolvedValue({data: {id: 3}});
            const octokit = {rest: {checks: {update: updateCheckMock}}};
            const prCheck = {checkRunId: 3, checkName: 'push-status', checkRunUrl: 'u', hookType: 'onBranchMerge'};
            // @ts-ignore
            await checks.updatePRCheckNoPipelinesTriggered(octokit, pushTarget, prCheck, 'custom summary');
            expect(updateCheckMock).toHaveBeenCalledWith(expect.objectContaining({
                output: {title: 'No workflows to run', summary: 'custom summary'},
            }));
        });
    });
});
