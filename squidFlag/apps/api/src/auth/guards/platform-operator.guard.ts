import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  Inject,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { APP_ENV } from '../../platform/config/app-env.token';
import type { AppEnv } from '../../platform/config/env.schema';

interface RequestWithHeaders {
  headers: {
    authorization?: string;
  };
}

@Injectable()
export class PlatformOperatorGuard implements CanActivate {
  constructor(@Inject(APP_ENV) private readonly config: AppEnv) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithHeaders>();

    const authorization = request.headers.authorization;
    const match = authorization?.match(/^Bearer ([^\s]+)$/i);

    if (!match) {
      throw new UnauthorizedException('Invalid platform operator token');
    }

    const token = match[1];

    if (!token) {
      throw new UnauthorizedException('Invalid platform operator token');
    }

    const providedToken = Buffer.from(token, 'utf8');
    const configuredToken = Buffer.from(
      this.config.PLATFORM_OPERATOR_TOKEN ?? '',
      'utf8',
    );

    if (
      providedToken.length !== configuredToken.length ||
      !timingSafeEqual(providedToken, configuredToken)
    ) {
      throw new UnauthorizedException('Invalid platform operator token');
    }

    return true;
  }
}
