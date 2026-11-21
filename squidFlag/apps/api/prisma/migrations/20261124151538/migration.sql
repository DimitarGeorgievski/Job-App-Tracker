/*
  Warnings:

  - You are about to drop the column `expiresAt` on the `SdkKey` table. All the data in the column will be lost.
  - You are about to drop the column `keyHash` on the `SdkKey` table. All the data in the column will be lost.
  - You are about to drop the column `label` on the `SdkKey` table. All the data in the column will be lost.
  - You are about to drop the column `last4` on the `SdkKey` table. All the data in the column will be lost.
  - You are about to drop the column `lastUsedAt` on the `SdkKey` table. All the data in the column will be lost.
  - You are about to drop the column `prefix` on the `SdkKey` table. All the data in the column will be lost.
  - You are about to drop the column `type` on the `SdkKey` table. All the data in the column will be lost.
  - A unique constraint covering the columns `[flagEnvironmentConfigId]` on the table `FlagEnvironmentConfig` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[keyId]` on the table `SdkKey` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `flagEnvironmentConfigId` to the `FlagEnvironmentConfig` table without a default value. This is not possible if the table is not empty.
  - Added the required column `keyId` to the `SdkKey` table without a default value. This is not possible if the table is not empty.
  - Added the required column `secretHash` to the `SdkKey` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updatedAt` to the `SdkKey` table without a default value. This is not possible if the table is not empty.

*/
-- DropForeignKey
ALTER TABLE "FlagRule" DROP CONSTRAINT "FlagRule_organizationId_flagEnvironmentConfigId_fkey";

-- DropForeignKey
ALTER TABLE "SdkKey" DROP CONSTRAINT "SdkKey_organizationId_environmentId_fkey";

-- DropIndex
DROP INDEX "SdkKey_keyHash_key";

-- AlterTable
ALTER TABLE "FlagEnvironmentConfig" ADD COLUMN     "flagEnvironmentConfigId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "FlagRule" ALTER COLUMN "flagEnvironmentConfigId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "SdkKey" DROP COLUMN "expiresAt",
DROP COLUMN "keyHash",
DROP COLUMN "label",
DROP COLUMN "last4",
DROP COLUMN "lastUsedAt",
DROP COLUMN "prefix",
DROP COLUMN "type",
ADD COLUMN     "keyId" TEXT NOT NULL,
ADD COLUMN     "projectId" UUID,
ADD COLUMN     "secretHash" TEXT NOT NULL,
ADD COLUMN     "updatedAt" TIMESTAMPTZ(3) NOT NULL,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1,
ALTER COLUMN "environmentId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "SdkKeyOutbox" (
    "id" UUID NOT NULL,
    "keyId" UUID NOT NULL,
    "event" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reconciledAt" TIMESTAMPTZ(3),

    CONSTRAINT "SdkKeyOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SdkKeyOutbox_keyId_version_key" ON "SdkKeyOutbox"("keyId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "FlagEnvironmentConfig_flagEnvironmentConfigId_key" ON "FlagEnvironmentConfig"("flagEnvironmentConfigId");

-- CreateIndex
CREATE UNIQUE INDEX "SdkKey_keyId_key" ON "SdkKey"("keyId");

-- RenameForeignKey
ALTER TABLE "SdkKey" RENAME CONSTRAINT "SdkKey_createdByUserId_fkey" TO "SdkKeyCreatedBy";

-- AddForeignKey
ALTER TABLE "FlagRule" ADD CONSTRAINT "FlagRule_flagEnvironmentConfigId_fkey" FOREIGN KEY ("flagEnvironmentConfigId") REFERENCES "FlagEnvironmentConfig"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SdkKey" ADD CONSTRAINT "SdkKey_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SdkKey" ADD CONSTRAINT "SdkKeyProject" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SdkKey" ADD CONSTRAINT "SdkKeyEnvironment" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
