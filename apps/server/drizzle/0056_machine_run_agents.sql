ALTER TABLE "machine_runs" ADD COLUMN "agent_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL;
