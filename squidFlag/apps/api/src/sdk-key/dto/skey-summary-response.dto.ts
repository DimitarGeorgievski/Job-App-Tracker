export class SdkKeySummaryResponseDto {
  id: string;
  keyId: string;
  scope: 'organization' | 'project' | 'environment';
  organizationId: string;
  projectId?: string;
  environmentId?: string;
  version: number;
  isActive: boolean;

  constructor() {
    this.id = '';
    this.keyId = '';
    this.scope = 'organization';
    this.organizationId = '';
    this.projectId = undefined;
    this.environmentId = undefined;
    this.version = 0;
    this.isActive = false;
  }
}
