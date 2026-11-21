-- DropForeignKey
ALTER TABLE "FlagRule" DROP CONSTRAINT "FlagRule_organizationId_flagEnvironmentConfigId_fkey";

-- AddForeignKey
ALTER TABLE "FlagRule" ADD CONSTRAINT "FlagRule_organizationId_flagEnvironmentConfigId_fkey" FOREIGN KEY ("organizationId", "flagEnvironmentConfigId") REFERENCES "FlagEnvironmentConfig"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
