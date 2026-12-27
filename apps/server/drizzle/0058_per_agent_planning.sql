-- The execution lease becomes precise: at most one OPEN run per session, unlimited history.
DROP INDEX "machine_runs_session";
CREATE UNIQUE INDEX "machine_runs_open_session" ON "machine_runs" ("session_id") WHERE "status" IN ('queued', 'claimed', 'running');
-- A planning session belongs to one agent persona's continuous presence in the project.
ALTER TABLE "sessions" ADD COLUMN "agent_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL;
