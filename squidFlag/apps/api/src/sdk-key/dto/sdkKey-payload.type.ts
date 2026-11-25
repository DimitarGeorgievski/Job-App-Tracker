export type KeyScopePayload = {
  keyId: string;
  organizationId: string;
  projectId: string | null;
  environmentId: string | null;
  secretHash: string;
  version: number;
};

export type RevokePayload = {
  keyId: string;
  organizationId: string;
  projectId: string | null;
  environmentId: string | null;
  version: number;
};

export type ActivatePayload = {
  newKeyId: string;
  organizationId: string;
  projectId: string | null;
  environmentId: string | null;
  newSecretHash: string;
  newVersion: number;
};

export type SdkKeyPayload = KeyScopePayload | RevokePayload | ActivatePayload;
