export type KeyScopePayload = {
  keyId: string;
  organizationId: string;
  projectId: string | null;
  environmentId: string | null;
  secretHash: string;
  version: number;
  expiresAt: string | null;
};

export type RevokePayload = {
  keyId: string;
  organizationId: string;
  projectId: string | null;
  environmentId: string | null;
  version: number;
  expiresAt: string | null;
};

export type ActivatePayload = {
  newKeyId: string;
  organizationId: string;
  projectId: string | null;
  environmentId: string | null;
  newSecretHash: string;
  newVersion: number;
  expiresAt: string | null;
};

export type SdkKeyPayload = KeyScopePayload | RevokePayload | ActivatePayload;
