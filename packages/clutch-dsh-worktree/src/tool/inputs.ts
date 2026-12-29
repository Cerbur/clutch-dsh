import { z } from 'zod';
// JSON Schema carries the bound to providers. The tool enforces it in UTF-16 units.
export function maxUtf16(schema: z.ZodString, maximum: number) {
  return schema
    .refine((value) => value.length <= maximum, `Maximum length: ${maximum} UTF-16 units.`)
    .meta({ maxLength: maximum });
}

/** Portable integer range validator without nonportable JSON Schema numeric bounds. */
export function boundedInt(minimum: number, maximum: number) {
  return z
    .number()
    .refine(
      (value) => Number.isInteger(value) && value >= minimum && value <= maximum,
      `Must be an integer between ${minimum} and ${maximum}.`,
    );
}

export const text = z.string().trim().min(1);
export const prompt = z
  .string()
  .refine((value) => value.trim().length > 0, 'prompt must not be empty')
  .describe('Nonblank message text, delivered verbatim.');
export const model = z
  .object({
    provider: text.describe(
      'Exact provider id from clutch_list_models, not a display name.',
    ),
    model: text.describe('Exact model id within that provider.'),
    reasoningEffort: text
      .optional()
      .describe('Supported effort id; omitted/null uses this model’s default.'),
  })
  .strict()
  .describe(
    'Provider/model override object, never a string; omitted/null inherits the caller’s selection. For inheritance omit the entire object; do not supply empty provider/model fields.',
  );
export const worktreeModel = z
  .object({
    provider: text.describe(
      'Exact provider id from clutch_worktree_models, not a display name.',
    ),
    model: text.describe('Exact model id within that provider.'),
    reasoningEffort: text
      .optional()
      .describe('Supported effort id; omitted/null uses this model’s default.'),
  })
  .strict()
  .describe(
    'Provider/model override object, never a string; omitted/null inherits the caller’s selection. For inheritance omit the entire object; do not supply empty provider/model fields.',
  );
export const workspace = z
  .object({
    workspaceId: text
      .optional()
      .describe(
        'Calling Workspace id; omitted/null uses it. Other Workspaces and paths are rejected.',
      ),
  })
  .strict();
