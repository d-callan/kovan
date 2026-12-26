ALTER TABLE "projects" ADD COLUMN "mode" text DEFAULT 'planning' NOT NULL;--> statement-breakpoint
CREATE TABLE "project_graduation_approvals" (
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_graduation_approvals_pk" PRIMARY KEY("project_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "project_graduation_approvals" ADD CONSTRAINT "project_graduation_approvals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_graduation_approvals" ADD CONSTRAINT "project_graduation_approvals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;