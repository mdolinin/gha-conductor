# gha-conductor

> A GitHub App built with [Probot](https://github.com/probot/probot) that provide more flexible GitHub Actions workflow for monorepo repositories.

## Why gha-conductor exists

Currently, GitHub Actions does not support monorepo repositories natively.
You can define workflows in `.github/workflows` directory, but if you have a monorepo repository, you might want to run different workflows for different subdirectories.
This can be achieved by using `paths` filter in the workflow definition, but it is not very flexible and can be hard to maintain.

## Features

- Define CI/CD workflows closer to the project code (any directory in the repository)
- Reuse common workflows across multiple projects
- Trigger workflows based on PR open/updated, closed or merged events
- Trigger workflows based on what files changed in the pull request
- Trigger workflows based on what branch the pull request is merged into
- Trigger workflows on pushes to a branch with `onPush` hooks (by branch, changed files, commit message and pusher), test them on a branch before merging, and replay changed hooks against recent pushes
- Trigger workflows based on /slash commands in PR comments (e.g. `/validate param=value`)
  ![pr-comment-command](./docs/pr-comment-command.png)
- Automatically reload hooks from `.gha.yaml` files when pushing to any branch that already exists in the database (force-push safe)
- Self-heal a branch's cached hooks if a push webhook for it is ever missed - the next PR event (open, or merge for `onBranchMerge` hooks) detects the cached commit sha no longer matches the branch's current HEAD and reconciles just the changed `.gha.yaml` files before evaluating what to trigger
- Manually reload all hooks from `.gha.yaml` files by adding label `gha-conductor:load` to PR
- Run multiple workflows in parallel for the same event
- Report status of the workflow run as GitHub checks
  ![pr-status-check](./docs/green-pr-checks.png)
- Aggregate status of the all triggered workflows for the same event and report it as `pr-satus` GitHub check
  ![pr-status-multiple-workflows](./docs/pr-status-multiple-workflows.png)
- Provide ability to require all workflows to pass before merging PR (just add `pr-status` check to branch protection rules)
- Verify changes in `.gha.yaml` files w/o merge into main branch by open PR with changes
- Re-run all workflows from PR checks page
- Re-run specific workflow from PR checks page
- Re-run only failed workflows from PR checks page (save time and resources)
  ![checks-re-run-options](./docs/checks-re-run-options.png)
- Sync status of executed workflows with GitHub checks manually and automatically
  ![pr-status-sync](./docs/pr-status-sync.png)
- Show workflow logs in PR checks page
- Link to the workflow run from PR checks page
- Validate `.gha.yaml` files against JSON schema and check name uniqueness with error messages in PR diff
  ![pr-diff-yaml-errors](./docs/pr-diff-yaml-errors.png)
- Define repo specific configuration using probot configuration file `.github/gha-conductor-config.yaml`

## What gha-conductor does

This app provides a way to define which workflows should be run for each event.
During the workflow run, the app will create corresponding GitHub checks.

Currently, it supports the following events:

| Event                | GitHub check name  | Description                                                                                                                                              |
|----------------------|--------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------|
| `onPullRequest`      | `pr-status`        | `opened`, `rereopened`, `synchronize`, `edited` - when a pull request is opened, reopened, synchronized or the base branch of a pull request was changed |
| `onBranchMerge`      | `pr-merge`         | `merged` - when a branch is merged into another branch                                                                                                   |
| `onPullRequestClose` | `pr-close`         | `closed` - when a pull request is closed and not merged                                                                                                  |
| `onSlashCommand`     | `pr-slash-command` | `issue_comment.created`, `issue_comment.edited` - when a comment with slash command is created or edited                                                 |

It uses `.gha.yaml` files to define which workflows should be run for each event.
Json schema for `.gha.yaml` files can be found in `schemas/gha_yaml_schema.json` directory.

#### Hooks of a pull request come from its base branch

`onPullRequest`, `onPullRequestClose` and `onSlashCommand` hooks always run as defined on the pull request's base branch.
A pull request that changes a `.gha.yaml` file does not change what runs for it: hooks it adds, changes or removes
(including `pipelineRef.ref`, `pipelineRef.name` and their params) take effect only once it is merged.
gha-conductor still validates the changed files on `pr-status`, and reports them on an informational
`pr-hooks-not-applied` check (conclusion `neutral`, never blocking).
`onBranchMerge` hooks of a merged pull request use the merged files, which are now part of the base branch.

This also applies to a pull request that fixes a broken hook on the base branch (for example a `pipelineRef.ref` that no longer exists):
the PR still runs the base branch's broken hook, so its `pr-status` fails until the fix is merged.
Merge such a fix with that check failing (an admin merge if `pr-status` is a required check).

#### Only trusted base branches define a pull request's hooks

A pull request can target any branch, including one that nobody reviews. So `onPullRequest`, `onPullRequestClose` and
`onSlashCommand` hooks run only when the pull request's base branch is trusted:

- it is the repository's default branch, or
- changing it requires a pull request with at least one approving review, through an active ruleset
  (a `pull_request` rule) or classic branch protection ("Require a pull request before merging" with required approvals).

For any other base branch, no hooks of those types run. gha-conductor reports this on an informational
`pr-hooks-untrusted-base` check (conclusion `neutral`, never blocking) that names the base branch and the reason, and logs a warning.
A slash command on such a pull request gets a reply instead of runs. Merging into such a branch runs no `onBranchMerge`
hooks either, because a merge that needs no review would otherwise run unreviewed hooks. `onPush` hooks are not affected.

The protection lookup is cached for 60 seconds per branch. It fails closed: if gha-conductor cannot read a branch's
rulesets or branch protection, that base branch is untrusted (and the error is logged). A missing `Administration`
permission is not an error: only rulesets then count for that branch.

Known limit: bypass actors are not considered. A branch counts as trusted when its ruleset or branch protection requires
review, even if the pull request's author is on that ruleset's bypass list or is an admin and "Do not allow bypassing the
above settings" is off. Keep bypass lists of trusted base branches as short as those of the default branch.

Permissions: rulesets are read with the `Metadata` (read) permission that every GitHub App has.
Classic branch protection can only be read with the `Administration` (read) repository permission. Grant it only if
you protect non-default base branches with classic branch protection instead of rulesets; without it those branches are untrusted.

Example of `.gha.yaml` file:

```yaml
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
        COMMAND: make ${command} ${args} # ${command} and ${args} will be replaced with values from the comment slash command
    triggerConditions:
      slashCommands:
        - "validate"
      fileChangesMatchAny: *defaultFileChangeTrigger
```

Files can be places in any directory in the repository.
App uses `worfklow_dispatch` event to trigger GitHub Actions workflows.

`fileChangesMatchAny` uses [minimatch](https://github.com/isaacs/minimatch) to match file changes.
Patterns are matched against the changed file's path **relative to the repository root**, no matter where the hooks file lives
(e.g. `settings.gradle` matches only the root `settings.gradle`, not `namespaces/platform/settings.gradle`).
To match relative to the hooks file's own directory, start the pattern with `./`:
in `namespaces/platform/.gha.yaml`, `./settings.gradle` matches `namespaces/platform/settings.gradle`
and `./gradle/scripts/**` matches `namespaces/platform/gradle/scripts/**`.
Files and directories starting with a period (e.g. `.gha.yaml`) are matched by `*` and `**` too (minimatch `dot: true`).
If pattern starts with `!`, it will be ignored.

GitHub Actions workflows should be defined in `.github/workflows` directory and should have `workflow_dispatch` trigger.
Example of GitHub Actions workflow:

```yaml
name: "Common job"
run-name: "${{ inputs.PIPELINE_NAME }}"
on:
  workflow_dispatch: # This is required to be able to trigger the workflow from the app
    inputs: # extra inputs can be added to the workflow and will be provided by the app from context, params or sharedParams
      PIPELINE_NAME: # Required to be able to differentiate between jobs
        required: true
      SERIALIZED_VARIABLES: # workaround the 10 input limit by serializing the variables into a JSON string
        required: true

permissions:
  id-token: write   # This is required for requesting the JWT
  contents: read    # This is required for actions/checkout

jobs:
  Execute_Task:
    name: "${{ github.event.inputs.PIPELINE_NAME }}" # Required to be able to differentiate between jobs
    runs-on: ubuntu-latest
    timeout-minutes: 5 # This is the maximum time the job can run for
    env:
      SERIALIZED_VARIABLES: ${{ github.event.inputs.SERIALIZED_VARIABLES }}
    steps:
      - name: Load Serialized Variables
        run: |
          variables=$(echo $SERIALIZED_VARIABLES | jq -r 'to_entries|map("\(.key)=\(.value|tostring)")|.[]')
          while IFS= read -r line; do
              echo "$line" >> $GITHUB_ENV
          done <<< "$variables"
      - name: Check out Code
        uses: actions/checkout@v4
        with:
          fetch-depth: 0 # We need to fetch all history so that we can checkout the PR merge commit
          # We check out github.event.pull_request.merge_commit_sha
          # to ensure we are testing the exact code that will be merged into the base branch
          ref: ${{ env.PR_MERGE_SHA }} # Provided via SERIALIZED_VARIABLES
      - name: Execute Task
        env:
          USER_HOME: ${{ github.workspace }}
        working-directory: ${{ env.ROOT_DIR }}
        run: ${{ env.COMMAND }}
```

## Direct pushes

`onBranchMerge` hooks can also run when automation pushes straight to a branch without a pull request
(for example a bot that bumps a version file). This is opt-in per hook through a `directPush` block inside
`triggerConditions`. Hooks without `directPush` never fire on pushes. The check created for these runs is `push-status`.

```yaml
onBranchMerge:
  - name: deploy
    pipelineRef:
      name: common-job
    pipelineRunValues:
      params:
        COMMAND: make deploy
    triggerConditions:
      destinationBranchMatchesAny: ["main"]
      fileChangesMatchAny:
        - "apps/example-app/deploy/values.yaml"
      directPush:
        pusherIsAny: ["release-bot"]    # required, non-empty
        commitMessageContainsAny:       # optional
          - "promote example-app"
```

A hook fires on a push when **all** of the following hold:

- the pushed branch matches `destinationBranchMatchesAny` (same matching as for PR merges)
- at least one changed file matches `fileChangesMatchAny` (same matching as above)
- `sender.login` of the push is in `pusherIsAny` (exact, case-sensitive; logins of GitHub Apps include the `[bot]` suffix)
- `commitMessageContainsAny` is absent, or some commit message in the push contains one of the entries (case-sensitive substring, no regex)

`pusherIsAny` is required. `commitMessageContainsAny` entries must be at least 3 characters long. `directPush` is allowed only under `onBranchMerge`.
An invalid `directPush` is reported as an annotation on the PR check. When hooks are loaded without PR validation (on a push, or with the `gha-conductor:load` label), an invalid `directPush` is ignored with a warning: the hook is still stored and still fires on PR merges, but never on pushes.

Behavior to be aware of:

- On a branch other than the default branch, direct push hooks run only if that branch is trusted, as for pull request
  base branches (see [Only trusted base branches define a pull request's hooks](#only-trusted-base-branches-define-a-pull-requests-hooks)).
- Whether a push is allowed is decided from the hook config as it was **before** the push.
  A change made in a direct push, such as adding a pusher or widening the files, takes effect from the next push.
  The workflow file extension is read before the hooks are reloaded, from the cached app config; when that cache is cold, it comes from the default branch.
- The cached hooks must not be newer than the push's `before` sha. Each cached hook records the sha it was loaded at, and the push triggers it only if `before` is that sha or ahead of it.
  Hooks loaded at the pushed sha itself, at a sha `before` is behind or diverged from, or whose comparison fails (fail closed) are skipped. Hooks cached before this sha was recorded are used, with a warning.
- If reloading the hooks for a push fails, that push triggers nothing (fails closed).
- Pushes to branches whose hooks are not cached yet trigger nothing.
- A hook runs at most once per merge commit sha, whichever of the PR merge path and the push path handles it first.
  This relies on the pushed sha being equal to the PR's `merge_commit_sha`, which holds for merges, squashes and rebases created by GitHub.
  If the push path comes second, `push-status` says "Already triggered by the pull request merge; see pr-merge."
  If the PR path comes second, `pr-merge` says "Already triggered by a direct push of this commit; see push-status."
- A push that is a merge of a pull request into that branch is left to the PR merge path. A push counts as a PR merge when GitHub reports a merged PR for the pushed commit with `merge_commit_sha` equal to the pushed sha and `base.ref` equal to the branch. If that lookup fails with an API error, nothing triggers for that push (fails closed).
  That lookup can lag right after a merge, so when the push changes the hooks file of a hook that could fire, it is repeated up to 3 more times, 3 seconds apart, before the push is handled as a direct push.
- Pushes that create a branch, tag pushes, and branch deletes never trigger. A new branch has no config from before the push.
- The `push-status` check is created only when at least one hook matches.
- For pushes of 20 or more commits, and for force pushes that are not new branches, changed files come from the compare API.
  GitHub documents up to 300 changed files and up to 250 commits per comparison. The file list comes from the first page only, and a warning is logged when it reaches 300.
- A failed-run PR comment is not posted for push runs, because there is no PR.

### Variables passed to pipelines

Push runs use the same variable names as PR runs, so existing shared pipelines work unchanged.

| Key                                                                    | Value on push                                              |
|------------------------------------------------------------------------|------------------------------------------------------------|
| `PR_HEAD_REF`, `PR_BASE_REF`                                           | pushed branch                                              |
| `PR_HEAD_SHA`, `PR_MERGE_SHA`                                          | sha after the push                                         |
| `PR_BASE_SHA`                                                          | sha before the push (all zeros on a new branch)            |
| `PR_NUMBER`                                                            | `""` (empty string)                                        |
| `PR_ACTION`                                                            | `"push"`                                                   |
| `TRIGGER_EVENT`                                                        | `"push"` (`"pull_request"` on PR merge runs)               |
| `PUSH_BEFORE_SHA`, `PUSH_AFTER_SHA`, `PUSH_BRANCH`, `PUSH_PUSHER`, `PUSH_FORCED` | from the push payload (`PUSH_FORCED` is `"true"` or `"false"`) |
| `CONCURRENCY_KEY`                                                      | `<teamNamespace>-<moduleName>-<hook name>-<branch>` (also set on PR merge runs)  |

`TRIGGER_EVENT` and `CONCURRENCY_KEY` are set for `onBranchMerge` and `onPush` runs. For `onBranchMerge` runs, pipeline `params` (shared or per pipeline) are merged last, so they can override them.
For `onPush` runs the app-set variables (`HOOK_CONFIG`, `TRIGGER_EVENT`, `CONCURRENCY_KEY`, `PR_*` and `PUSH_*`) are merged last and cannot be overridden by `params`.
Pipelines that comment on `PR_NUMBER` must guard on `PR_NUMBER != ''`.

### Concurrency

gha-conductor does not serialize runs. Pipelines used with `directPush` should declare:

```yaml
concurrency:
  group: ${{ fromJSON(inputs.SERIALIZED_VARIABLES).CONCURRENCY_KEY || github.run_id }}
  cancel-in-progress: false
```

GitHub then runs one at a time per key and keeps only the newest pending run ("latest wins").
A replaced pending run shows as cancelled in its per-workflow check.

### Loop safety

Pipelines often push back to the same branch as the same account (version bumps, write-backs).
Scope the hook so it does not match the commit its own pipeline writes: `fileChangesMatchAny` (and optionally `commitMessageContainsAny`)
must not match the files or message of that commit. For example, a pipeline that promotes `apps/example-app/deploy/values.yaml`
and then writes `apps/example-app/CHANGELOG.md` back as `release-bot` is safe, as long as the hook only lists `deploy/values.yaml`.
A hook with `fileChangesMatchAny: ["apps/example-app/**"]` would retrigger itself.

### Security notes

- Only `sender.login` counts. Commit author and committer fields are never used.
- Use a distinct identity per kind of automation (for example one GitHub App per agent class, pushing as `name[bot]`),
  so `pusherIsAny` can allow them separately. A single shared account makes it mean "any automation".
- Commit message markers match any commit in the push, so treat pusher and files as the real gate and markers only as a narrowing filter.
- `directPush` does not change who can push. Branch protection and bypass lists still decide that.
- Direct pushes skip PR-time checks such as `pr-status`. If you rely on those for these paths, move the validation into the pipeline.

## onPush hooks

An `onPush` hook is a standalone hook type that runs on pushes to a branch, with no pull request and no `onBranchMerge`
hook involved. Use it for work that should follow commits landing on a branch, such as deploying when
a bot or an agent pushes a change. The check created for these runs is `push-status`.

```yaml
onPush:
  - name: deploy
    pipelineRef:
      name: common-job
    pipelineRunValues:
      params:
        COMMAND: make deploy
    triggerConditions:
      branchMatchesAny: ["main"]          # required
      fileChangesMatchAny:                # optional
        - "apps/example-app/**"
      anyOf:                              # optional: OR of AND groups
        - pusherIsAny: ["release-bot"]
        - commitMessageContainsAny: ["[deploy example-app]"]
```

### Conditions

A hook fires on a push when the pushed branch matches `branchMatchesAny` **and** every list present at the top level matches **and**,
if `anyOf` is present, at least one `anyOf` entry matches (all lists inside that entry must match).

- `branchMatchesAny`: required; globs matched against the pushed branch (minimatch, dotfiles included).
- `fileChangesMatchAny`: globs; matches when any file changed by the push matches (minimatch, dotfiles included).
- `commitMessageContainsAny`: case-sensitive substrings, no regex; matches when any commit message in the push contains one.
- `pusherIsAny`: exact, case-sensitive logins matched against `sender.login` only (logins of GitHub Apps include the `[bot]` suffix); commit author and committer are never used.
- Entries must be at least 3 characters long, and every list must be non-empty. An `anyOf` entry needs at least one list.
- A condition on who or what pushed is required: `pusherIsAny` or `commitMessageContainsAny` must be present at the top level, or in every `anyOf` entry. A hook that only matches branch and files is rejected, so it can't fire on every push by anyone.

The `push-status` check output lists which hooks triggered and why, and which did not.

Pushes that never trigger `onPush` hooks:

- branch deletes, pushes to refs that are not branches (tags), and pushes made by the app itself (loop guard)
- pushes with no commits, unless they are force-pushes (force-pushes are evaluated)
- pull request merges; those are handled by the merge path (`onBranchMerge`), see [Direct pushes](#direct-pushes)

### Variables for onPush runs

`onPush` runs use the push variables from [Variables passed to pipelines](#variables-passed-to-pipelines) (`PR_NUMBER` is empty, `PR_ACTION` is `"push"`, `PUSH_*` describe the push)
and add:

| Key                 | Value                                                                                              |
|---------------------|----------------------------------------------------------------------------------------------------|
| `TRIGGER_EVENT`     | `"push"`                                                                                           |
| `HOOK_CONFIG`       | `"trusted"` or `"draft"`, see below                                                                |
| `CONCURRENCY_KEY`   | `<prefix>-<branch>` for trusted runs, `<prefix>-<branch>-draft` for draft runs (`<prefix>` is the hook's unique pipeline prefix) |

Draft runs get their own concurrency key, so a test run on a branch never cancels or queues behind a real run. See [Concurrency](#concurrency) for the workflow snippet.

### Trust model

`onPush` hooks that fire for real (`HOOK_CONFIG=trusted`) always come from the **default branch**, whichever branch is pushed to.
A branch can't grant itself a run by editing its own `.gha.yaml`.

- A push to the default branch is authorized only by hooks stored **before** that push, and only if they are not newer than the push's `before` sha.
  A push can't authorize itself: a change to the hooks made in that push takes effect from the next push.
- A pull request that changes an `onPush` hook is reviewed like any other change; once merged to the default branch, the new hook is live.
- The default branch's cached hooks are refreshed by pushes to it and by pull requests into it. If a push webhook to the default branch is missed,
  the trusted `onPush` config can be stale until the next pull request or a `gha-conductor:load` label.

### Testing on a branch (draft hooks)

To try a new or changed `onPush` hook before merging it, push the change to a branch. The hooks files that branch changed relative to
the default branch are read from the branch, and their `onPush` hooks run as **draft** hooks, in addition to the trusted ones:

- the check is `push-status (draft)` (the trusted one is `push-status`), and the run gets `HOOK_CONFIG=draft`
- the workflow is dispatched on the **pushed branch**, always, ignoring `pipelineRef.ref`
- a draft hook fires only for pushes to the branch it comes from, and still has to match its own conditions, including `branchMatchesAny`
- draft runs never create or update a `push-status` check, including when re-run
- a branch never removes or replaces trusted hooks: the default branch's version of every hook still runs under `push-status`, even when the branch
  edits, removes or breaks that hooks file. The branch's version runs next to it, as a draft, under `push-status (draft)`

Pipelines should guard dangerous steps on `HOOK_CONFIG`, for example deploy to production only when it is `trusted`.

If any hooks file changed on the branch is invalid (schema or YAML errors, a file that can't be fetched, or a pipeline prefix repeated across the changed files),
the push gets a failing `push-status (draft)` check with annotations on the offending files, and no draft hooks run for that push.
The trusted hooks, including those of the broken file, still run under `push-status`.

If the compare call against the default branch fails, the push gets no draft hooks and a warning is logged. If the compare is truncated at 300 files,
hooks files beyond the limit get no draft run, and a warning is logged. Trusted hooks run as always in both cases.

#### Rulesets

If you use required checks, require only `push-status`, never `push-status (draft)`. The draft check appears only on pushes to branches
that change hooks files, and it can fail by design while someone is iterating, so requiring it would block unrelated pushes and
merges that never produce it (a required check that is never reported blocks forever).
Never require the per-job check names either: a draft hook can reuse a trusted hook's pipeline prefix, so its job checks can carry the same names.

### Replay of changed hooks in a pull request

When a pull request is opened or updated (`opened`, `synchronize`) and it changes `onPush` hooks whose `branchMatchesAny` matches the PR's base branch,
gha-conductor replays those hooks against the last 20 `push` and `force-push` entries of the base branch and reports the result in an informational
`onpush-replay` check (conclusion `neutral`, never blocking). For each hook it says on how many of the recent pushes it would have fired, with the shas and reasons,
or the most common reason it did not. Pushes that were pull request merges are excluded, and nothing is dispatched.
Use it to see whether the new conditions are too wide or too narrow before merging.
What it learns about each past push is cached in memory, so a PR updated many times re-reads only the activity list (see [Caches](#caches-and-how-to-invalidate-them)).

### API cost of onPush hooks

- Every push to a non-default branch makes one compare call (`<default branch>...<pushed sha>`) to find the branch's changed hooks files for drafts.
- Hooks whose `branchMatchesAny`, or whose pusher lists, can't match the push are dropped before anything else is looked up, so they cost no GitHub calls.
  Only hooks that could still fire make the push's own compare and the pull request lookup.

### Loop safety for onPush

Do not allow-list an identity that the triggered workflow itself pushes with. If `pusherIsAny` contains `release-bot` and the workflow
pushes back to the same branch as `release-bot`, every run triggers the next. Scope the hook with `fileChangesMatchAny` or `commitMessageContainsAny`
so it does not match its own write-back, or push back with a different identity (see [Loop safety](#loop-safety) under Direct pushes).
Pushes made by the app itself are always ignored.

### Running next to `directPush`

`onPush` and `directPush` are independent. If an `onBranchMerge` hook with `directPush` and an `onPush` hook cover the same files, **both run** on one push,
each with its own workflow run and a `push-status` check. Keep only one of them for a given job if you want a single run.

## Usage

* Install the app on your GitHub account or organization
* Create `.gha.yaml` files in your repository
* Define GitHub Actions workflows in `.github/workflows` directory
* Run the app
* (First time only) Open PR and add label `gha-conductor:load` to trigger the app to load all `.gha.yaml` files and create corresponding hooks in the database
* When you create a pull request, merge a branch or close a pull request, the app will trigger the workflows defined in `.gha.yaml` files
* During the workflow run, the app will create corresponding GitHub checks for each job defined in `.gha.yaml` file
* (Optional) Update branch protection rules to require successful `pr-status` check before merging

## Examples
- Example of monorepo setup that uses `gha-conductor` can be found in [mdolinin/mono-repo-example](https://github.com/mdolinin/mono-repo-example) repository.

## How it works

Sequence diagram of how the app works for PR event:

```mermaid
sequenceDiagram
    participant GitHub
    participant App
    participant Workflows

    GitHub->>App: Send pull request event
    App->>App: Check what files changed in PR
    App->>App: Find what workflows needs to be triggered
    App->>Workflows: Trigger all requested workflows jobs
    App->>GitHub: Create pr-status check
    loop until all triggered jobs completed
        Workflows->>App: Notify workflow job queued
        App->>GitHub: Create check for triggered workflow job
        Workflows->>App: Notify workflow job in_progress
        App->>GitHub: Update workflow job check in_progress
        App->>GitHub: Update pr-status check in_progress
        Workflows->>App: Notify workflow job completed
        App->>GitHub: Update workflow run check completed
    end
    App->>App: Calculate conclusion
    App->>GitHub: Update pr-status check with conclusion
```    

### When app will not trigger workflows on PR event

- if PR is opened from fork
- if PR is not mergeable
- if PR has no files changed
- if PR targets a base branch that is neither the default branch nor requires pull request review (see [Only trusted base branches define a pull request's hooks](#only-trusted-base-branches-define-a-pull-requests-hooks))

### When app will not trigger workflow on /slash command in PR comment

- if comment made by bot
- if comment made PR is closed
- if comment made by user that has no write access to the repository
- if PR is opened from fork
- if comment does not contain any slash command in the first line
- if PR targets an untrusted base branch (see above)

## Persistence
App uses PostgreSQL database to store information about which workflows should be triggered for each event and workflow executions that were triggered.
- `@databases/pg` is used to interact with the database.
- `pg-migrations` is used to manage database schema. Migrations are located in `migrations` directory.
- `@databases/pg-typed` and `@databases/pg-schema-cli` are used to generate TypeScript types and JSON schemas from the database schema. Generated types and schema are located in `src/__generated__` directory.

## Configuration

- App leverages [Probot configuration plugin](https://github.com/probot/octokit-plugin-config) to provide a way to define repo specific configuration or organization wide configuration.
- App uses `.github/gha-conductor-config.yaml` file to define repo specific configuration.
- Available configuration options(default values are shown):

```yaml
gha_hooks_file: .gha.yaml
workflow_file_extension: .yaml
```

- Environment variables can be used to override app configuration options.
- Available environment variables:
  - `APP_CONFIG_FILE` - name of the configuration file (default: `gha-conductor-config.yaml`)
  - `DEFAULT_GHA_HOOKS_FILE_NAME` - name of the file that contains hooks configurations file (default: `.gha.yaml`)
  - `DEFAULT_WORKFLOW_FILE_EXTENSION` - extension of the GitHub Actions workflow files inside `.github/workflows` folder (default: `.yaml`)
  - `ONPUSH_REPLAY_CACHE_SIZE` - how many past pushes the `onpush-replay` check keeps in memory (default: `1000`; `0` disables the cache)

### Caches and how to invalidate them

Hook definitions are cached in Postgres (`gha_hooks`). Everything else below is in-memory: each app process (replica) has its own copy,
and it is empty after a restart. **Restarting the app (a rolling restart of every replica) invalidates all in-memory caches.**

| Cache | Where | Refreshed automatically | Invalidate manually |
|---|---|---|---|
| Hooks of each branch (`.gha.yaml` rows) | Postgres `gha_hooks` | pushes that change a hooks file; PR events reconcile a branch whose cached sha is behind its HEAD | add the `gha-conductor:load` label to a PR, or delete the repo's rows from `gha_hooks` (reloaded on the next event) |
| Repo app config (`.github/gha-conductor-config.yaml`) | memory, per repo | a push changing the config file on `main` or `master` | restart the app |
| The app's own bot login (loop guard) | memory | never (it doesn't change) | restart the app |
| "Default branch has no hooks" marker | memory, per repo, keyed by the branch head sha | the next push to the default branch (a new head) reloads it | restart the app |
| `onpush-replay` push facts (files, messages, PR-merge verdict of a past push) | memory, LRU of `ONPUSH_REPLAY_CACHE_SIZE` pushes, keyed by repo, branch and `before...after` | never needed: a push's shas fix its contents. "Not a PR merge" is only cached for pushes older than 10 minutes, and failed lookups are never cached | restart the app; set `ONPUSH_REPLAY_CACHE_SIZE=0` to turn it off |

## Setup

```sh
# Install dependencies
yarn
# Generate schemas
yarn generate
# Apply db migrations
yarn db:migrate
# Generate db schema
yarn db:generate
# Run the bot
yarn start
# Run tests
yarn test
```

## Docker

```sh
# 1. Build container
docker build -t gha-conductor .

# 2. Start container
docker run -e APP_ID=<app-id> -e PRIVATE_KEY=<pem-value> -e WEBHOOK_SECRET=<secret-value> -e LOG_LEVEL=info -e DATABASE_URL=<postgres://user:pass@localhost:5432/postgres> gha-conductor
```

## Self-hosting

1. [Register a new GitHub App](https://probot.github.io/docs/deployment/#register-the-github-app)
2. Install the app on your account or organization. Optionally grant the `Administration` (read) repository permission,
   needed only if pull requests target non-default branches protected by classic branch protection rather than rulesets
   (see [Only trusted base branches define a pull request's hooks](#only-trusted-base-branches-define-a-pull-requests-hooks))
3. Create a new PostgreSQL database
4. Apply database migrations
    ```sh
    export DATABASE_URL=<your-database-url>
    yarn db:migrate
    ```
5. Set the following environment variables:
   - `APP_ID` - the ID of the GitHub App
   - `PRIVATE_KEY` - the private key of the GitHub App, base64 encoded
   - `WEBHOOK_SECRET` - the secret used to secure webhooks
   - `LOG_LEVEL` - the log level (default: `info`)
   - `DATABASE_URL` - the URL of the PostgreSQL database (format: `postgres://user:pass@localhost:5432/postgres`)
6. Run the app as a Docker container
    ```sh
    docker run -e APP_ID=<app-id> -e PRIVATE_KEY=<pem-value> -e WEBHOOK_SECRET=<secret-value> -e LOG_LEVEL=info -e DATABASE_URL=<db-url> ghcr.io/mdolinin/gha-conductor:latest
    ```
7. Update the webhook URL in the GitHub App settings to point to your server
8. (Optional) Update branch protection rules to require successful `pr-status` check before merging

### Upgrading

The container does not apply migrations on start. Before rolling out a new image, apply the migrations of that
version to the database (they are idempotent):

```sh
export DATABASE_URL=<your-database-url>
yarn db:migrate
```

Migrations are written so the previous version keeps working against the migrated schema, so migrate first, then deploy.

- **v1.24.0 (direct pushes)** adds migration `0006`. Without it the new version fails to record PR merge and push runs.
  It builds an index on `gha_workflow_runs`, which blocks writes to that table while it runs (seconds on typical sizes).
  If you roll back to an earlier version, runs started by a direct push have no PR number and their `push-status` check
  may not be updated by the older version; PR runs are unaffected.

- **v1.25.0 (onPush hooks)** adds migration `0007` (new `onPush` hook type, `push_trigger_conditions` on `gha_hooks`, `hook_config` on `gha_workflow_runs`).
  Apply it before deploying. If you roll back to an earlier image, that image rewrites hook rows without `onPush` hooks when it reloads them.
  After upgrading again, force a full reload: add the `gha-conductor:load` label to a PR, or delete the repo's rows from `gha_hooks`.

## Contributing

If you have suggestions for how gha-conductor could be improved, or want to report a bug, open an issue! We'd love all and any contributions.

For more, check out the [Contributing Guide](CONTRIBUTING.md).

## License

[ISC](LICENSE) © 2024 mdolinin
