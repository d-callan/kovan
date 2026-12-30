ALTER TABLE "tasks" ADD COLUMN "experiment_publication_state" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "experiment_publication_error" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "experiment_publication_at" timestamp with time zone;