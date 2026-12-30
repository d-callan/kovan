-- destructive-change: reviewed
-- Slice 5 simplification: discoveries become free-form experiments. Core identity,
-- participation, conversation, and agent approvals are preserved by renaming; imposed
-- note/question/decision/proposal/scratch-run/file-sync structures are removed.
ALTER TABLE "orgs" RENAME COLUMN "brainwaves_workspace_id" TO "experiments_workspace_id";--> statement-breakpoint
ALTER TABLE "discoveries" RENAME TO "experiments";--> statement-breakpoint
ALTER TABLE "experiments" RENAME COLUMN "brainwaves_workspace_id" TO "experiments_workspace_id";--> statement-breakpoint
ALTER TABLE "experiments" RENAME COLUMN "abandoned_at" TO "archived_at";--> statement-breakpoint
UPDATE "experiments" SET "archived_at" = COALESCE("archived_at", "graduated_at", now()) WHERE "status" IN ('abandoned', 'graduated');--> statement-breakpoint
UPDATE "experiments" SET "status" = 'archived' WHERE "status" IN ('abandoned', 'graduated');--> statement-breakpoint
ALTER TABLE "experiments" DROP COLUMN "graduated_at";--> statement-breakpoint
ALTER TABLE "experiments" DROP COLUMN "graduated_workspace_id";--> statement-breakpoint
ALTER TABLE "experiments" DROP COLUMN "graduated_project_id";--> statement-breakpoint
ALTER TABLE "discovery_participants" RENAME TO "experiment_participants";--> statement-breakpoint
ALTER TABLE "experiment_participants" RENAME COLUMN "discovery_id" TO "experiment_id";--> statement-breakpoint
ALTER TABLE "discovery_messages" RENAME TO "experiment_messages";--> statement-breakpoint
ALTER TABLE "experiment_messages" RENAME COLUMN "discovery_id" TO "experiment_id";--> statement-breakpoint
ALTER TABLE "discovery_agent_requests" RENAME TO "experiment_agent_requests";--> statement-breakpoint
ALTER TABLE "experiment_agent_requests" RENAME COLUMN "discovery_id" TO "experiment_id";--> statement-breakpoint
ALTER TABLE "tasks" RENAME COLUMN "discovery_id" TO "experiment_id";--> statement-breakpoint
ALTER TABLE "experiments" RENAME CONSTRAINT "discoveries_org_id_orgs_id_fk" TO "experiments_org_id_orgs_id_fk";--> statement-breakpoint
ALTER TABLE "experiments" RENAME CONSTRAINT "discoveries_brainwaves_workspace_id_workspaces_id_fk" TO "experiments_experiments_workspace_id_workspaces_id_fk";--> statement-breakpoint
ALTER TABLE "experiments" RENAME CONSTRAINT "discoveries_created_by_users_id_fk" TO "experiments_created_by_users_id_fk";--> statement-breakpoint
ALTER TABLE "experiments" RENAME CONSTRAINT "discoveries_workspace_directory_unique" TO "experiments_workspace_directory_unique";--> statement-breakpoint
ALTER TABLE "experiment_participants" RENAME CONSTRAINT "discovery_participants_discovery_id_user_id_pk" TO "experiment_participants_experiment_id_user_id_pk";--> statement-breakpoint
ALTER TABLE "experiment_participants" RENAME CONSTRAINT "discovery_participants_discovery_id_discoveries_id_fk" TO "experiment_participants_experiment_id_experiments_id_fk";--> statement-breakpoint
ALTER TABLE "experiment_participants" RENAME CONSTRAINT "discovery_participants_user_id_users_id_fk" TO "experiment_participants_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "experiment_participants" RENAME CONSTRAINT "discovery_participants_invited_by_users_id_fk" TO "experiment_participants_invited_by_users_id_fk";--> statement-breakpoint
ALTER TABLE "experiment_messages" RENAME CONSTRAINT "discovery_messages_discovery_id_discoveries_id_fk" TO "experiment_messages_experiment_id_experiments_id_fk";--> statement-breakpoint
ALTER TABLE "experiment_messages" RENAME CONSTRAINT "discovery_messages_user_id_users_id_fk" TO "experiment_messages_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "experiment_agent_requests" RENAME CONSTRAINT "discovery_agent_requests_discovery_id_discoveries_id_fk" TO "experiment_agent_requests_experiment_id_experiments_id_fk";--> statement-breakpoint
ALTER TABLE "experiment_agent_requests" RENAME CONSTRAINT "discovery_agent_requests_message_id_discovery_messages_id_fk" TO "experiment_agent_requests_message_id_experiment_messages_id_fk";--> statement-breakpoint
ALTER TABLE "experiment_agent_requests" RENAME CONSTRAINT "discovery_agent_requests_requester_id_users_id_fk" TO "experiment_agent_requests_requester_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "experiment_agent_requests" RENAME CONSTRAINT "discovery_agent_requests_agent_user_id_users_id_fk" TO "experiment_agent_requests_agent_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "experiment_agent_requests" RENAME CONSTRAINT "discovery_agent_requests_owner_id_users_id_fk" TO "experiment_agent_requests_owner_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "tasks" RENAME CONSTRAINT "tasks_discovery_id_discoveries_id_fk" TO "tasks_experiment_id_experiments_id_fk";--> statement-breakpoint
ALTER TABLE "orgs" RENAME CONSTRAINT "orgs_brainwaves_workspace_id_workspaces_id_fk" TO "orgs_experiments_workspace_id_workspaces_id_fk";--> statement-breakpoint
ALTER INDEX "discoveries_org" RENAME TO "experiments_org";--> statement-breakpoint
ALTER INDEX "discovery_participants_user" RENAME TO "experiment_participants_user";--> statement-breakpoint
ALTER INDEX "discovery_messages_discovery" RENAME TO "experiment_messages_experiment";--> statement-breakpoint
ALTER INDEX "discovery_agent_requests_owner" RENAME TO "experiment_agent_requests_owner";--> statement-breakpoint
ALTER INDEX "discovery_agent_requests_discovery" RENAME TO "experiment_agent_requests_experiment";--> statement-breakpoint
DROP TABLE "discovery_experiment_artifacts";--> statement-breakpoint
DROP TABLE "discovery_experiment_runs";--> statement-breakpoint
DROP TABLE "discovery_experiment_proposals";--> statement-breakpoint
DROP TABLE "discovery_decisions";--> statement-breakpoint
DROP TABLE "discovery_questions";--> statement-breakpoint
DROP TABLE "discovery_note_revisions";--> statement-breakpoint
DROP TABLE "discovery_file_syncs";
