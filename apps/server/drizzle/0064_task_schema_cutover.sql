-- Demote sessions behind durable tasks in the stored schema too. These are renames of the
-- same rows, not compatibility copies: existing work keeps its identity while the API moves
-- to task vocabulary.
ALTER TABLE "sessions" RENAME TO "tasks";--> statement-breakpoint

ALTER TABLE "session_participants" RENAME TO "task_participants";--> statement-breakpoint
ALTER TABLE "task_participants" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint

ALTER TABLE "session_changes" RENAME TO "task_changes";--> statement-breakpoint
ALTER TABLE "task_changes" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint

ALTER TABLE "session_approvals" RENAME TO "task_approvals";--> statement-breakpoint
ALTER TABLE "task_approvals" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint

ALTER TABLE "turns" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "transcript_chunks" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "plan_steps" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "step_offers" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "comments" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "memories" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "activities" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "path_locks" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "handoffs" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "outcomes" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "journal_events" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "subagents" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint
ALTER TABLE "machine_runs" RENAME COLUMN "session_id" TO "task_id";--> statement-breakpoint

ALTER INDEX "sessions_workspace_status" RENAME TO "tasks_workspace_status";--> statement-breakpoint
ALTER INDEX "sessions_project_lifecycle" RENAME TO "tasks_project_lifecycle";--> statement-breakpoint
ALTER INDEX "sessions_owner" RENAME TO "tasks_owner";--> statement-breakpoint
ALTER INDEX "turns_session_key" RENAME TO "turns_task_key";--> statement-breakpoint
ALTER INDEX "plan_steps_session" RENAME TO "plan_steps_task";--> statement-breakpoint
ALTER INDEX "step_offers_session" RENAME TO "step_offers_task";--> statement-breakpoint
ALTER INDEX "comments_session" RENAME TO "comments_task";--> statement-breakpoint
ALTER INDEX "activities_session" RENAME TO "activities_task";--> statement-breakpoint
ALTER INDEX "journal_events_session" RENAME TO "journal_events_task";--> statement-breakpoint
ALTER INDEX "subagents_session" RENAME TO "subagents_task";--> statement-breakpoint
ALTER INDEX "machine_runs_open_session" RENAME TO "machine_runs_open_task";
