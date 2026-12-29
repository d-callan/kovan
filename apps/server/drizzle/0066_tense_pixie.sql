CREATE TABLE "machine_connector_instances" (
	"machine_id" uuid NOT NULL,
	"instance_id" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "machine_connector_instances_machine_id_instance_id_pk" PRIMARY KEY("machine_id","instance_id")
);
--> statement-breakpoint
ALTER TABLE "machine_runs" ADD COLUMN "claimed_instance_id" text;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "active_connector_instance_id" text;--> statement-breakpoint
ALTER TABLE "machine_connector_instances" ADD CONSTRAINT "machine_connector_instances_machine_id_machines_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "machine_connector_instances_machine_seen" ON "machine_connector_instances" USING btree ("machine_id","last_seen_at");