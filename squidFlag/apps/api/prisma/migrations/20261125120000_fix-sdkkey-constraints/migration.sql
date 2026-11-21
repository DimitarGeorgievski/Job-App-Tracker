
-- Corrective migration: Fix SdkKey scope check and FlagRule FK

-- 1. Fix SdkKey scope constraint.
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
        ("projectId" IS NULL AND "environmentId" IS NULL)
        OR
        ("projectId" IS NOT NULL AND "environmentId" IS NOT NULL)
    );

-- 2. Fix FlagRule composite foreign key.
DO $$
DECLARE
    constraint_name TEXT;
BEGIN
    IF to_regclass('"FlagRule"') IS NULL THEN
        RAISE EXCEPTION 'Expected table "FlagRule" does not exist';
    END IF;

    IF to_regclass('"FlagEnvironmentConfig"') IS NULL THEN
        RAISE EXCEPTION 'Expected table "FlagEnvironmentConfig" does not exist';
    END IF;

    -- Remove either known previous FK definition.
    FOREACH constraint_name IN ARRAY ARRAY[
        'FlagRule_flagEnvironmentConfigId_fkey',
        'FlagRule_organizationId_flagEnvironmentConfigId_fkey'
    ]
    LOOP
        IF EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname = constraint_name
              AND conrelid = to_regclass('"FlagRule"')
        ) THEN
            EXECUTE format(
                'ALTER TABLE "FlagRule" DROP CONSTRAINT %I',
                constraint_name
            );
        END IF;
    END LOOP;
END
$$;

ALTER TABLE "FlagRule"
    ADD CONSTRAINT "FlagRule_organizationId_flagEnvironmentConfigId_fkey"
    FOREIGN KEY ("organizationId", "flagEnvironmentConfigId")
    REFERENCES "FlagEnvironmentConfig"("organizationId", "id")
    ON DELETE SET NULL ("flagEnvironmentConfigId")
    ON UPDATE RESTRICT;
