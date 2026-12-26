CREATE TABLE "machine_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"machine_id" uuid NOT NULL,
	"instructions" text,
	"harness" text,
	"model" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"process_id" text,
	"end_reason" text,
	"error" text,
	"claimed_by" uuid,
	"claimed_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"run_heartbeat_at" timestamp with time zone,
	"cancellation_requested_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "machine_runs" ADD CONSTRAINT "machine_runs_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_runs" ADD CONSTRAINT "machine_runs_machine_id_machines_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_runs" ADD CONSTRAINT "machine_runs_claimed_by_users_id_fk" FOREIGN KEY ("claimed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "machine_runs_session" ON "machine_runs" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "machine_runs_machine_status" ON "machine_runs" USING btree ("machine_id","status","updated_at");--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "instructions";--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "machine_harness";--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "machine_model";--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "machine_started_at";--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "machine_run_heartbeat_at";--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "machine_completed_at";--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "machine_error";