export class RotateSdkKeyResponseDto {
  newKeyId: string;
  newSecret: string; // returned exactly once after rotation
  newSecretHash: string;
  newVersion: number;

  constructor() {
    this.newKeyId = '';
    this.newSecret = '';
    this.newSecretHash = '';
    this.newVersion = 0;
  }
}
