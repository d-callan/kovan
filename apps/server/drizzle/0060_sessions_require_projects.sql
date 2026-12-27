-- 4.4 end-state: every session belongs to a project, guaranteed by the database rather than
-- by convention. Migration 0059 already moved every projectless row into its workspace's
-- default project, and both creation paths always carry one.
ALTER TABLE "sessions" ALTER COLUMN "project_id" SET NOT NULL;
