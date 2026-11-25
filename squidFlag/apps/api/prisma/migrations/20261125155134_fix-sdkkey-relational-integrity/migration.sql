ALTER TABLE "SdkKeyOutbox"
  ADD COLUMN "claimedAt" TIMESTAMPTZ(3),
  ADD COLUMN "nextAttemptAt" TIMESTAMPTZ(3),
  ADD COLUMN "completedAt" TIMESTAMPTZ(3),
  ADD COLUMN "lastError" VARCHAR(2000);

CREATE INDEX "SdkKeyOutbox_status_nextAttemptAt_createdAt_idx"
  ON "SdkKeyOutbox" ("status", "nextAttemptAt", "createdAt");

DO $$
BEGIN
  IF to_regclass('"SdkKey"') IS NULL THEN
    RAISE EXCEPTION 'Expected table "SdkKey" does not exist';
  END IF;

  ALTER TABLE "SdkKey" DROP CONSTRAINT IF EXISTS "SdkKeyProject";
  ALTER TABLE "SdkKey" DROP CONSTRAINT IF EXISTS "SdkKeyEnvironment";
  ALTER TABLE "SdkKey" DROP CONSTRAINT IF EXISTS "SdkKey_organizationId_projectId_fkey";
  ALTER TABLE "SdkKey" DROP CONSTRAINT IF EXISTS "SdkKey_organizationId_projectId_environmentId_fkey";

  ALTER TABLE "SdkKey"
    ADD CONSTRAINT "SdkKeyProject"
    FOREIGN KEY ("organizationId", "projectId")
    REFERENCES "Project" ("organizationId", "id")
    ON DELETE RESTRICT ON UPDATE RESTRICT;

  ALTER TABLE "SdkKey"
    ADD CONSTRAINT "SdkKeyEnvironment"
    FOREIGN KEY ("organizationId", "projectId", "environmentId")
    REFERENCES "Environment" ("organizationId", "projectId", "id")
    ON DELETE RESTRICT ON UPDATE RESTRICT;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'SdkKey_scope_check'
      AND conrelid = to_regclass('"SdkKey"')
  ) THEN
    ALTER TABLE "SdkKey"
      ADD CONSTRAINT "SdkKey_scope_check"
      CHECK (NOT ("projectId" IS NULL AND "environmentId" IS NOT NULL));
  END IF;
END
$$;
