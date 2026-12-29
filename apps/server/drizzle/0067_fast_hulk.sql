CREATE TABLE "discoveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"brainwaves_workspace_id" uuid NOT NULL,
	"directory" text NOT NULL,
	"title" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"abandoned_at" timestamp with time zone,
	"graduated_at" timestamp with time zone,
	"graduated_workspace_id" uuid,
	CONSTRAINT "discoveries_workspace_directory_unique" UNIQUE("brainwaves_workspace_id","directory")
);
--> statement-breakpoint
CREATE TABLE "discovery_participants" (
	"discovery_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"invited_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discovery_participants_discovery_id_user_id_pk" PRIMARY KEY("discovery_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "orgs" ADD COLUMN "brainwaves_workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "discoveries" ADD CONSTRAINT "discoveries_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discoveries" ADD CONSTRAINT "discoveries_brainwaves_workspace_id_workspaces_id_fk" FOREIGN KEY ("brainwaves_workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discoveries" ADD CONSTRAINT "discoveries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discoveries" ADD CONSTRAINT "discoveries_graduated_workspace_id_workspaces_id_fk" FOREIGN KEY ("graduated_workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_participants" ADD CONSTRAINT "discovery_participants_discovery_id_discoveries_id_fk" FOREIGN KEY ("discovery_id") REFERENCES "public"."discoveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_participants" ADD CONSTRAINT "discovery_participants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_participants" ADD CONSTRAINT "discovery_participants_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "discoveries_org" ON "discoveries" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "discovery_participants_user" ON "discovery_participants" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "orgs" ADD CONSTRAINT "orgs_brainwaves_workspace_id_workspaces_id_fk" FOREIGN KEY ("brainwaves_workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;