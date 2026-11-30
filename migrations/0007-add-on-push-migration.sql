ALTER TYPE hook_type ADD VALUE IF NOT EXISTS 'onPush';
ALTER TABLE gha_hooks ADD COLUMN IF NOT EXISTS push_trigger_conditions JSONB NULL;
ALTER TABLE gha_workflow_runs ADD COLUMN IF NOT EXISTS hook_config TEXT NOT NULL DEFAULT 'trusted';
