import { type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { PlatformOperatorGuard } from '../src/auth/guards/platform-operator.guard';
import type { AppEnv } from '../src/platform/config/env.schema';

describe('PlatformOperatorGuard', () => {
  const configuredToken = 'test-platform-operator-token-123456789';
  let guard: PlatformOperatorGuard;

  const createExecutionContext = (authorization?: string): ExecutionContext => {
    const request = {
      headers: {
        authorization,
      },
    };

    return {
      switchToHttp: () => ({
        getRequest: () => request,
      }),
      getClass: jest.fn(),
      getHandler: jest.fn(),
    } as unknown as ExecutionContext;
  };

  beforeEach(() => {
    const config = {
      PLATFORM_OPERATOR_TOKEN: configuredToken,
    } as AppEnv;

    guard = new PlatformOperatorGuard(config);
  });

  it('allows a valid Bearer token', () => {
    const context = createExecutionContext(`Bearer ${configuredToken}`);

    expect(guard.canActivate(context)).toBe(true);
  });

  it('rejects a missing Authorization header', () => {
    const context = createExecutionContext();

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('rejects an empty Bearer token', () => {
    const context = createExecutionContext('Bearer ');

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('rejects an incorrect token', () => {
    const context = createExecutionContext('Bearer incorrect-token');

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('rejects a token with a different length', () => {
    const context = createExecutionContext('Bearer short');

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('rejects Basic authorization scheme', () => {
    const context = createExecutionContext(`Basic ${configuredToken}`);

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('rejects authorization without Bearer prefix', () => {
    const context = createExecutionContext(configuredToken);

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });
});
