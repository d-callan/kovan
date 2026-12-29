CREATE TABLE "discovery_agent_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discovery_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"requester_id" uuid NOT NULL,
	"agent_user_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "discovery_id" uuid;--> statement-breakpoint
ALTER TABLE "discovery_agent_requests" ADD CONSTRAINT "discovery_agent_requests_discovery_id_discoveries_id_fk" FOREIGN KEY ("discovery_id") REFERENCES "public"."discoveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_agent_requests" ADD CONSTRAINT "discovery_agent_requests_message_id_discovery_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."discovery_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_agent_requests" ADD CONSTRAINT "discovery_agent_requests_requester_id_users_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_agent_requests" ADD CONSTRAINT "discovery_agent_requests_agent_user_id_users_id_fk" FOREIGN KEY ("agent_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discovery_agent_requests" ADD CONSTRAINT "discovery_agent_requests_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "discovery_agent_requests_owner" ON "discovery_agent_requests" USING btree ("owner_id","status");--> statement-breakpoint
CREATE INDEX "discovery_agent_requests_discovery" ON "discovery_agent_requests" USING btree ("discovery_id","created_at");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_discovery_id_discoveries_id_fk" FOREIGN KEY ("discovery_id") REFERENCES "public"."discoveries"("id") ON DELETE cascade ON UPDATE no action;