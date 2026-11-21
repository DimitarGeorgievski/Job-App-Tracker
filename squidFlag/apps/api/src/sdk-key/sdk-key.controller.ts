import { Controller, Post, Get, Body, Param, Query } from '@nestjs/common';
import { SdkKeyService } from './sdk-key.service';
import { CreateSdkKeyDto } from './dto/create-skey.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequireOrgPermission } from '../rbac/org-permission.decorator';

@Controller('sdk-keys')
export class SdkKeyController {
  constructor(private readonly service: SdkKeyService) {}

  @Post('organizations/:orgId/sdk-keys')
  @RequireOrgPermission('sdk:create')
  async create(
    @Param('orgId') orgId: string,
    @Body() body: CreateSdkKeyDto,
    @CurrentUser() user: { sub: string },
  ) {
    return await this.service.createKey(
      orgId,
      user.sub,
      body.projectId,
      body.environmentId,
    );
  }

  @Post('organizations/:orgId/projects/:projId/sdk-keys')
  @RequireOrgPermission('sdk:create')
  async createForProject(
    @Param('orgId') orgId: string,
    @Param('projId') projId: string,
    @Body() body: CreateSdkKeyDto,
    @CurrentUser() user: { sub: string },
  ) {
    return await this.service.createKey(
      orgId,
      user.sub,
      projId,
      body.environmentId,
    );
  }

  @Post('organizations/:orgId/projects/:projId/environments/:envId/sdk-keys')
  @RequireOrgPermission('sdk:create')
  async createForEnvironment(
    @Param('orgId') orgId: string,
    @Param('projId') projId: string,
    @Param('envId') envId: string,
    @Body() body: CreateSdkKeyDto,
    @CurrentUser() user: { sub: string },
  ) {
    return await this.service.createKey(orgId, user.sub, projId, envId);
  }

  @Get()
  @RequireOrgPermission('sdk:view')
  async list(
    @CurrentUser() _user: { sub: string },
    @Query('orgId') orgId?: string,
    @Query('projId') projId?: string,
    @Query('envId') envId?: string,
  ) {
    return await this.service.listKeys(_user.sub, orgId, projId, envId);
  }

  @Get(':keyId')
  @RequireOrgPermission('sdk:view')
  async get(
    @Param('keyId') keyId: string,
    @CurrentUser() _user: { sub: string },
  ) {
    return await this.service.getKey(keyId);
  }

  @Post(':keyId/rotate')
  @RequireOrgPermission('sdk:rotate')
  async rotate(
    @Param('keyId') keyId: string,
    @CurrentUser() user: { sub: string },
  ) {
    return await this.service.rotateKey(keyId, user.sub);
  }

  @Post(':keyId/revoke')
  @RequireOrgPermission('sdk:revoke')
  async revoke(
    @Param('keyId') keyId: string,
    @CurrentUser() user: { sub: string },
  ) {
    return await this.service.revokeKey(keyId, user.sub);
  }
}
