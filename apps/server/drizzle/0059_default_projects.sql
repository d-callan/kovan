ALTER TABLE "projects" ADD COLUMN "is_default" boolean NOT NULL DEFAULT false;

-- Every existing workspace gets its default project in implementation mode: the legacy
-- workspace surface wearing project clothes, so zero-friction work goes on unchanged.
INSERT INTO "projects" ("org_id", "workspace_id", "name", "summary", "mode", "is_default")
SELECT w."org_id", w."id", w."name", '', 'implementation', true FROM "workspaces" w;

-- Everything the workspace already did belongs to it.
UPDATE "sessions" s SET "project_id" = p."id"
FROM "projects" p
WHERE p."workspace_id" = s."workspace_id" AND p."is_default" AND s."project_id" IS NULL;
