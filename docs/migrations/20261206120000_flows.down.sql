-- Reverte 20261206120000_flows (só remove o que a migration criou).
DROP TABLE IF EXISTS "flow_run_steps";
DROP TABLE IF EXISTS "flow_runs";
DROP TABLE IF EXISTS "flows";
DROP TYPE IF EXISTS "FlowRunStatus";
DROP TYPE IF EXISTS "FlowTriggerType";
DROP TYPE IF EXISTS "FlowStatus";
