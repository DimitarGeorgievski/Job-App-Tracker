export class RotateSdkKeyResponseDto {
  newKeyId: string;
  newSecret: string;
  newVersion: number;

  constructor() {
    this.newKeyId = '';
    this.newSecret = '';
    this.newVersion = 0;
  }
}
