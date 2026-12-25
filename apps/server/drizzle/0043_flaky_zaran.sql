-- Machine ownership cannot be inferred safely after connector credential rotation; disposable pre-pilot machines are reset.
DELETE FROM "machines";--> statement-breakpoint
DROP INDEX "machines_workspace_name";--> statement-breakpoint
DROP INDEX "machines_org_name";--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "owner_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "access" text DEFAULT 'personal' NOT NULL;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "connector_version" text;--> statement-breakpoint
ALTER TABLE "machines" ADD CONSTRAINT "machines_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "machines_workspace_owner_name" ON "machines" USING btree ("workspace_id","owner_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "machines_org_owner_name" ON "machines" USING btree ("org_id","owner_id","name");