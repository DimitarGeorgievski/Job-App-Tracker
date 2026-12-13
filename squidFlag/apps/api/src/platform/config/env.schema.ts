import { z } from 'zod';

const nodeEnvSchema = z.enum(['development', 'test', 'staging', 'production']);
const appRoleSchema = z.enum(['all', 'control', 'evaluator']);
const baseEnvSchema = z.object({
  NODE_ENV: nodeEnvSchema.default('development'),
  APP_ROLE: appRoleSchema,
  PLATFORM_OPERATOR_TOKEN: z.string().min(32).optional(),
  HOST: z.string().trim().min(1).default('localhost'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  REDIS_URL: z
    .url('REDIS_URL must be a valid URL')
    .refine(
      (value) => value.startsWith('redis://') || value.startsWith('rediss://'),
      'REDIS_URL must use redis:// or rediss://',
    ),
  R2_ENDPOINT: z
    .url({
      error: 'R2_ENDPOINT must be a valid HTTPS URL',
      protocol: /^https$/,
    })
    .optional(),
  R2_BUCKET: z.string().trim().min(1).optional(),
  R2_ACCESS_KEY_ID: z.string().trim().min(1).optional(),
  R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  DATABASE_URL: z.string().trim().min(1).optional(),
  CORS_ORIGINS: z.string().optional(),
  SDK_KEY_PEPPER: z.string().min(32),
  JWT_SECRET: z.string().min(32).optional(),
  EVALUATOR_RATE_LIMIT_PER_MIN: z.number().default(100),
  EVALUATOR_RATE_LIMIT_WINDOW_S: z.number().default(60),
});
const databaseUrlSchema = z
  .url('DATABASE_URL must be a valid URL')
  .refine(
    (value) =>
      value.startsWith('postgresql://') || value.startsWith('postgres://'),
    'DATABASE_URL must use PostgreSQL',
  );
const roleEnvSchema = z.discriminatedUnion('APP_ROLE', [
  baseEnvSchema.extend({
    APP_ROLE: z.literal('all'),
    DATABASE_URL: databaseUrlSchema,
    PLATFORM_OPERATOR_TOKEN: z.string().min(32),
    CORS_ORIGINS: z.string().trim().min(1),
    JWT_SECRET: z.string().min(32),
  }),
  baseEnvSchema.extend({
    APP_ROLE: z.literal('control'),
    DATABASE_URL: databaseUrlSchema,
    PLATFORM_OPERATOR_TOKEN: z.string().min(32),
    CORS_ORIGINS: z.string().trim().min(1),
    JWT_SECRET: z.string().min(32),
  }),
  baseEnvSchema
    .extend({
      APP_ROLE: z.literal('evaluator'),
    })
    .refine((env) => env.DATABASE_URL === undefined, {
      message:
        'Evaluator must not have DATABASE_URL set; it reads only from Redis and R2',
      path: ['DATABASE_URL'],
    })
    .refine((env) => env.PLATFORM_OPERATOR_TOKEN === undefined, {
      message: 'Evaluator must not have PLATFORM_OPERATOR_TOKEN set',
      path: ['PLATFORM_OPERATOR_TOKEN'],
    })
    .refine(
      (env) =>
        env.R2_ENDPOINT &&
        env.R2_BUCKET &&
        env.R2_ACCESS_KEY_ID &&
        env.R2_SECRET_ACCESS_KEY,
      {
        message:
          'Evaluator requires R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY',
        path: [
          'R2_ENDPOINT',
          'R2_BUCKET',
          'R2_ACCESS_KEY_ID',
          'R2_SECRET_ACCESS_KEY',
        ],
      },
    ),
]);
function validateProductionConfig(env: z.infer<typeof roleEnvSchema>) {
  if (env.NODE_ENV !== 'production') return;
  if (!env.REDIS_URL.startsWith('rediss://'))
    throw new Error('Production requires a TLS-enabled REDIS_URL');
  if (!env.CORS_ORIGINS?.trim())
    throw new Error('CORS_ORIGINS is required in production');
  if (env.CORS_ORIGINS.split(',').some((origin) => origin.trim() === '*'))
    throw new Error('Wildcard CORS origins are not allowed in production');
}
function parseCorsOrigins(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return value.split(',').map((origin) => {
    const normalizedOrigin = origin.trim();
    let url: URL;
    try {
      url = new URL(normalizedOrigin);
    } catch {
      throw new Error('CORS_ORIGINS must contain valid URLs');
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.origin !== normalizedOrigin
    )
      throw new Error(
        'CORS_ORIGINS must contain origins without paths or trailing slashes',
      );
    return url.origin;
  });
}
export function parseEnv(env: Record<string, string | undefined | number>) {
  const normalizedEnv = {
    ...env,
    APP_ROLE: env.APP_ROLE ?? 'all',
  };
  const baseResult = baseEnvSchema.safeParse(normalizedEnv);
  if (!baseResult.success) {
    const details = baseResult.error.issues.map((issue) => {
      const variable = issue.path[0];
      const name = typeof variable === 'string' ? variable : 'environment';
      return `${name}: ${issue.message}`;
    });
    throw new Error(
      `Invalid environment configuration:\n${details.join('\n')}`,
    );
  }
  const roleResult = roleEnvSchema.safeParse(baseResult.data);
  if (!roleResult.success) {
    const details = roleResult.error.issues.map((issue) => {
      const variable = issue.path[0];
      const name = typeof variable === 'string' ? variable : 'environment';
      return `${name}: ${issue.message}`;
    });
    throw new Error(
      `Invalid environment configuration:\n${details.join('\n')}`,
    );
  }
  const parsedEnv = roleResult.data;
  validateProductionConfig(parsedEnv);
  const corsOrigins = parseCorsOrigins(parsedEnv.CORS_ORIGINS);
  return {
    ...parsedEnv,
    CORS_ORIGINS: corsOrigins,
  };
}

export type AppEnv = ReturnType<typeof parseEnv>;
export type NodeEnv = z.infer<typeof nodeEnvSchema>;
export type AppRole = z.infer<typeof appRoleSchema>;
