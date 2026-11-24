-- Corrective migration: Fix SdkKey scope constraint to allow project-only keys

-- 1. Fix SdkKey scope constraint.
-- The current constraint rejects project-only SDK Keys (projectId NOT NULL, environmentId NULL).
-- We replace it with a constraint that allows all three valid scopes:
--   1. Organization: projectId IS NULL AND environmentId IS NULL
--   2. Project: projectId IS NOT NULL AND environmentId IS NULL
--   3. Environment: projectId IS NOT NULL AND environmentId IS NOT NULL
DO $$
BEGIN
    IF to_regclass('"SdkKey"') IS NULL THEN
        RAISE EXCEPTION 'Expected table "SdkKey" does not exist';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'SdkKey_scope_check'
          AND conrelid = to_regclass('"SdkKey"')
    ) THEN
        ALTER TABLE "SdkKey"
            DROP CONSTRAINT "SdkKey_scope_check";
    END IF;
END
$$;

ALTER TABLE "SdkKey"
    ADD CONSTRAINT "SdkKey_scope_check"
    CHECK (
        -- Organization: both NULL
        ("projectId" IS NULL AND "environmentId" IS NULL)
        OR
        -- Project or Environment: projectId is NOT NULL (environmentId can be NULL or NOT NULL)
        ("projectId" IS NOT NULL)
    );

-- 2. Verify the constraint allows all three valid scopes and rejects invalid combinations.
-- Invalid: projectId IS NULL AND environmentId IS NOT NULL (would be an inconsistent state)
-- All other combinations are valid per the scope model.

COMMENT ON CONSTRAINT "SdkKey_scope_check" ON "SdkKey" IS 'Ensures valid SDK Key scope: organization (both NULL), project (projectId set, envId optional), or environment (both set)';