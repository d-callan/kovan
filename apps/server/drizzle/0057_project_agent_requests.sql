CREATE TABLE "project_agent_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "message_id" uuid NOT NULL REFERENCES "project_messages"("id") ON DELETE CASCADE,
  "requester_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "agent_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "owner_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "status" text NOT NULL DEFAULT 'pending',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "answered_at" timestamp with time zone
);
CREATE INDEX "project_agent_requests_owner" ON "project_agent_requests" ("owner_id", "status");
CREATE INDEX "project_agent_requests_project" ON "project_agent_requests" ("project_id", "created_at");
