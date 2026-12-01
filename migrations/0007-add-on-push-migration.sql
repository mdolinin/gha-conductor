ALTER TYPE hook_type ADD VALUE IF NOT EXISTS 'onPush';
ALTER TABLE gha_hooks ADD COLUMN IF NOT EXISTS push_trigger_conditions JSONB NULL;
ALTER TABLE gha_workflow_runs ADD COLUMN IF NOT EXISTS hook_config TEXT NOT NULL DEFAULT 'trusted';
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gha_workflow_runs_hook_config_check') THEN
        ALTER TABLE gha_workflow_runs ADD CONSTRAINT gha_workflow_runs_hook_config_check CHECK (hook_config IN ('trusted', 'draft'));
    END IF;
END
$$;
