-- Tasks can name the person accountable for them. In a draft this is the proposer's
-- suggestion for people to review; it never grants access or starts execution by itself.
ALTER TABLE "sessions" ADD COLUMN "owner_id" uuid REFERENCES "users" ("id") ON DELETE set null;

CREATE INDEX "sessions_owner" ON "sessions" ("owner_id");
