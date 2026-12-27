-- 4.5 foundation: a task's durable lifecycle is separate from the execution room's
-- open/ended state. Existing execution-active work stays active; merged work is done;
-- execution-ended unmerged work becomes review rather than pretending it was accepted.
ALTER TABLE "sessions" ADD COLUMN "task_state" text NOT NULL DEFAULT 'active';

UPDATE "sessions"
SET "task_state" = CASE
  WHEN "kind" <> 'task' THEN 'active'
  WHEN "status" = 'active' THEN 'active'
  WHEN "pr_state" = 'merged' THEN 'done'
  ELSE 'review'
END;

CREATE INDEX "sessions_project_lifecycle" ON "sessions" ("project_id", "task_state", "updated_at");
