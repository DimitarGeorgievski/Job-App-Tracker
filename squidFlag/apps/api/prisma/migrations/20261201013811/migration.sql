-- CreateEnum
CREATE TYPE "SdkAuthenticationReason" AS ENUM ('INVALID_FORMAT', 'KEY_NOT_FOUND', 'INVALID_SECRET', 'KEY_REVOKED', 'KEY_EXPIRED', 'INVALID_METADATA', 'AUTHENTICATION_UNAVAILABLE');

-- CreateTable
CREATE TABLE "SdkAuthenticationLog" (
    "id" UUID NOT NULL,
    "eventId" TEXT NOT NULL,
    "keyId" TEXT,
    "organizationId" UUID,
    "success" BOOLEAN NOT NULL,
    "reason" "SdkAuthenticationReason",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SdkAuthenticationLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SdkAuthenticationLog_eventId_key" ON "SdkAuthenticationLog"("eventId");

-- CreateIndex
CREATE INDEX "SdkAuthenticationLog_keyId_createdAt_idx" ON "SdkAuthenticationLog"("keyId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "SdkAuthenticationLog_organizationId_createdAt_idx" ON "SdkAuthenticationLog"("organizationId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "SdkAuthenticationLog_success_createdAt_idx" ON "SdkAuthenticationLog"("success", "createdAt" DESC);
