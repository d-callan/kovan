ALTER TABLE "sessions" ADD COLUMN "instructions" text;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "machine_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "machine_error" text;