CREATE TABLE "machine_run_queue" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"machine_id" uuid NOT NULL,
	"instructions" text NOT NULL,
	"harness" text,
	"model" text,
	"agent_user_id" uuid,
	"position" bigserial NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "machine_run_queue" ADD CONSTRAINT "machine_run_queue_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_run_queue" ADD CONSTRAINT "machine_run_queue_machine_id_machines_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_run_queue" ADD CONSTRAINT "machine_run_queue_agent_user_id_users_id_fk" FOREIGN KEY ("agent_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "machine_run_queue_task_position" ON "machine_run_queue" USING btree ("task_id","position");--> statement-breakpoint
CREATE INDEX "machine_run_queue_machine_position" ON "machine_run_queue" USING btree ("machine_id","position");--> statement-breakpoint
-- Existing data may already contain duplicate pending requests because request dispatch was
-- fire-and-forget. Keep the oldest request actionable and settle redundant newer copies before
-- creating the partial uniqueness invariant.
WITH ranked AS (
  SELECT "id", row_number() OVER (
    PARTITION BY "experiment_id", "agent_user_id" ORDER BY "created_at", "id"
  ) AS "rank"
  FROM "experiment_agent_requests"
  WHERE "status" = 'pending'
)
UPDATE "experiment_agent_requests" AS "request"
SET "status" = 'declined', "answered_at" = COALESCE("answered_at", now())
FROM ranked
WHERE "request"."id" = ranked."id" AND ranked."rank" > 1;--> statement-breakpoint

WITH ranked AS (
  SELECT "id", row_number() OVER (
    PARTITION BY "project_id", "agent_user_id" ORDER BY "created_at", "id"
  ) AS "rank"
  FROM "project_agent_requests"
  WHERE "status" = 'pending'
)
UPDATE "project_agent_requests" AS "request"
SET "status" = 'declined', "answered_at" = COALESCE("answered_at", now())
FROM ranked
WHERE "request"."id" = ranked."id" AND ranked."rank" > 1;--> statement-breakpoint

CREATE UNIQUE INDEX "experiment_agent_requests_pending_agent" ON "experiment_agent_requests" USING btree ("experiment_id","agent_user_id") WHERE status = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "project_agent_requests_pending_agent" ON "project_agent_requests" USING btree ("project_id","agent_user_id") WHERE status = 'pending';