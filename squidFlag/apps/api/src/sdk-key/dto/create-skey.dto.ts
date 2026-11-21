export class CreateSdkKeyDto {
  // scope is determined by URL path, not body
  // keyId is server-generated; client must NOT provide it
  expiresAt?: Date;
  projectId?: string;
  environmentId?: string;
}
