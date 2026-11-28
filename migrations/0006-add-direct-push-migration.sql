ALTER TABLE gha_hooks ADD COLUMN IF NOT EXISTS direct_push_pushers TEXT[] NULL;
ALTER TABLE gha_hooks ADD COLUMN IF NOT EXISTS direct_push_message_matchers TEXT[] NULL;
ALTER TABLE gha_workflow_runs ALTER COLUMN pr_number DROP NOT NULL;
ALTER TABLE gha_workflow_runs ADD COLUMN IF NOT EXISTS trigger_event TEXT NOT NULL DEFAULT 'pull_request';
ALTER TABLE gha_workflow_runs ADD COLUMN IF NOT EXISTS branch TEXT NULL;
CREATE INDEX IF NOT EXISTS idx_workflow_runs_name_merge_sha ON gha_workflow_runs (repo_full_name, name, merge_commit_sha, branch);
