import { uuidRegex } from 'src/rbac/uuid-regex';
import { z } from 'zod';

export const BatchUpdateEnvConfigDto = z
  .object({
    projectId: z.string().regex(uuidRegex),
    flagKeys: z.array(z.string()).nonempty(),
    updates: z
      .array(
        z.object({
          environmentId: z.string().regex(uuidRegex),
          enabled: z.boolean().optional(),
          defaultValue: z.boolean().optional(),
        }),
      )
      .nonempty(),
  })
  .refine(
    (data) => {
      const envIds = data.updates.map((u) => u.environmentId);
      return new Set(envIds).size === envIds.length;
    },
    { message: 'Duplicate environment IDs are not allowed' },
  )
  .refine(
    (data) => {
      const pairs = data.flagKeys.flatMap((flagKey) =>
        data.updates.map((update) => `${flagKey}|${update.environmentId}`),
      );
      return new Set(pairs).size === pairs.length;
    },
    {
      message: 'Duplicate flagKey + environmentId combinations are not allowed',
    },
  )
  .refine(
    (data) =>
      data.updates.every(
        (u) => u.enabled !== undefined || u.defaultValue !== undefined,
      ),
    {
      message:
        'Each update must provide at least one of: enabled, defaultValue',
    },
  );

export type BatchUpdateEnvConfigDto = z.infer<typeof BatchUpdateEnvConfigDto>;
