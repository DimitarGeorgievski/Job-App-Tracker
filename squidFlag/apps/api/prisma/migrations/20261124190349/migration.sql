/*
  Warnings:

  - You are about to drop the column `requestId` on the `AuditLog` table. All the data in the column will be lost.
  - You are about to drop the column `flagEnvironmentConfigId` on the `FlagEnvironmentConfig` table. All the data in the column will be lost.
  - Made the column `flagEnvironmentConfigId` on table `FlagRule` required. This step will fail if there are existing NULL values in that column.

*/
-- DropForeignKey
ALTER TABLE "FlagRule" DROP CONSTRAINT "FlagRule_flagEnvironmentConfigId_fkey";

-- DropForeignKey
ALTER TABLE "SdkKey" DROP CONSTRAINT "SdkKeyEnvironment";

-- DropForeignKey
ALTER TABLE "SdkKey" DROP CONSTRAINT "SdkKeyProject";

-- DropIndex
DROP INDEX "FlagEnvironmentConfig_flagEnvironmentConfigId_key";

-- AlterTable
ALTER TABLE "AuditLog" DROP COLUMN "requestId";

-- AlterTable
ALTER TABLE "FlagEnvironmentConfig" DROP COLUMN "flagEnvironmentConfigId";

-- AlterTable
ALTER TABLE "FlagRule" ALTER COLUMN "flagEnvironmentConfigId" SET NOT NULL;

-- CreateIndex
CREATE INDEX "SdkKeyOutbox_status_createdAt_idx" ON "SdkKeyOutbox"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "FlagRule" ADD CONSTRAINT "FlagRule_organizationId_flagEnvironmentConfigId_fkey" FOREIGN KEY ("organizationId", "flagEnvironmentConfigId") REFERENCES "FlagEnvironmentConfig"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SdkKey" ADD CONSTRAINT "SdkKeyProject" FOREIGN KEY ("organizationId", "projectId") REFERENCES "Project"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SdkKey" ADD CONSTRAINT "SdkKeyEnvironment" FOREIGN KEY ("organizationId", "projectId", "environmentId") REFERENCES "Environment"("organizationId", "projectId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SdkKeyOutbox" ADD CONSTRAINT "SdkKeyOutbox_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "SdkKey"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "SdkKey"
ADD CONSTRAINT "SdkKey_scope_check"
CHECK (
  ("projectId" IS NULL AND "environmentId" IS NULL)
  OR
  ("projectId" IS NOT NULL AND "environmentId" IS NULL)
  OR
  ("projectId" IS NOT NULL AND "environmentId" IS NOT NULL)
);