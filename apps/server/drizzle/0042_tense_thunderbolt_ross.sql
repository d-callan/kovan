ALTER TABLE "swarm_agents" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "swarm_messages" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "swarms" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_spend" DROP CONSTRAINT "agent_spend_swarm_id_swarms_id_fk";
--> statement-breakpoint
ALTER TABLE "ai_agents" DROP CONSTRAINT "ai_agents_hired_by_swarm_swarms_id_fk";
--> statement-breakpoint
ALTER TABLE "learnings" DROP CONSTRAINT "learnings_swarm_id_swarms_id_fk";
--> statement-breakpoint
DROP TABLE "swarm_agents" CASCADE;--> statement-breakpoint
DROP TABLE "swarm_messages" CASCADE;--> statement-breakpoint
DROP TABLE "swarms" CASCADE;--> statement-breakpoint
ALTER TABLE "agent_spend" DROP COLUMN "swarm_id";--> statement-breakpoint
ALTER TABLE "ai_agents" DROP COLUMN "hired_by_swarm";--> statement-breakpoint
ALTER TABLE "journal_events" DROP COLUMN "swarm_id";--> statement-breakpoint
ALTER TABLE "learnings" DROP COLUMN "swarm_id";