-- Draft tasks carry a durable brief, and decomposition batches record proposed ordering.
-- Dependencies are facts people and orchestration can use; execution remains explicit.
ALTER TABLE "sessions" ADD COLUMN "detail" text NOT NULL DEFAULT '';

CREATE TABLE "task_dependencies" (
  "task_id" uuid NOT NULL REFERENCES "sessions" ("id") ON DELETE cascade,
  "depends_on_task_id" uuid NOT NULL REFERENCES "sessions" ("id") ON DELETE cascade,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "task_dependencies_pkey" PRIMARY KEY ("task_id", "depends_on_task_id"),
  CONSTRAINT "task_dependencies_no_self" CHECK ("task_id" <> "depends_on_task_id")
);

CREATE INDEX "task_dependencies_depends_on" ON "task_dependencies" ("depends_on_task_id");
