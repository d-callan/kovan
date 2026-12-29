CREATE TABLE "discovery_experiment_artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"path" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"content_base64" text,
	"omitted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discovery_experiment_artifacts_run_kind_path_unique" UNIQUE("run_id","kind","path")
);
--> statement-breakpoint
CREATE TABLE "discovery_experiment_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discovery_id" uuid NOT NULL,
	"proposal_id" uuid,
	"machine_id" uuid NOT NULL,
	"title" text NOT NULL,
	"command" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"exit_code" integer,
	"end_reason" text,
	"error" text,
	"log" text,
	"created_by" uuid,
	"claimed_by" uuid,
	"claimed_instance_id" text,
	"claimed_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"run_heartbeat_at" timestamp with time zone,
	"cancellation_requested_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "discovery_experiment_artifacts" ADD CONSTRAINT "discovery_experiment_artifacts_run_id_discovery_experiment_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."discovery_experiment_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_experiment_runs" ADD CONSTRAINT "discovery_experiment_runs_discovery_id_discoveries_id_fk" FOREIGN KEY ("discovery_id") REFERENCES "public"."discoveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_experiment_runs" ADD CONSTRAINT "discovery_experiment_runs_proposal_id_discovery_experiment_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."discovery_experiment_proposals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_experiment_runs" ADD CONSTRAINT "discovery_experiment_runs_machine_id_machines_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_experiment_runs" ADD CONSTRAINT "discovery_experiment_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_experiment_runs" ADD CONSTRAINT "discovery_experiment_runs_claimed_by_users_id_fk" FOREIGN KEY ("claimed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "discovery_experiment_artifacts_run" ON "discovery_experiment_artifacts" USING btree ("run_id","kind");--> statement-breakpoint
CREATE INDEX "discovery_experiment_runs_discovery" ON "discovery_experiment_runs" USING btree ("discovery_id","created_at");--> statement-breakpoint
CREATE INDEX "discovery_experiment_runs_machine_status" ON "discovery_experiment_runs" USING btree ("machine_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "discovery_experiment_runs_proposal" ON "discovery_experiment_runs" USING btree ("proposal_id");