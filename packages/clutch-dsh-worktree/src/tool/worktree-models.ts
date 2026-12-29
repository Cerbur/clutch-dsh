import { z } from 'zod';
import type { ToolContext } from './context.js';
import { text } from './inputs.js';
import * as output from './outputs.js';

const modelsArgs = z
  .object({
    provider: text
      .optional()
      .describe(
        'Exact provider id to filter; omitted/null lists all providers. Unknown ids fail; unavailable providers retain diagnostics.',
      ),
  })
  .strict();

export function registerWorktreeModels(context: ToolContext): void {
  const { add, agent, options, check, scope } = context;
  add(
    'clutch_worktree_models',
    'Discover available model providers, model ids and reasoning efforts in DSH. Returns current Session model, deployment default, provider groups and per-provider failures. Read-only; changes no model or defaults. Omit model in clutch_worktree_spawn to inherit the caller model without querying this tool.',
    modelsArgs,
    output.object(
      {
        current: output.model,
        default: output.model,
        groups: output.array(
          output.object(
            { id: output.string, name: output.string, models: output.array(output.catalogModel) },
            ['id', 'name', 'models'],
          ),
        ),
        failures: output.array(
          output.object({ id: output.string, name: output.string, message: output.string }, [
            'id',
            'message',
          ]),
        ),
      },
      ['current', 'default', 'groups', 'failures'],
    ),
    async (args, exec) => {
      await scope();
      const catalog = await options.sessions.modelCatalog();
      const current = await options.sessions.currentModel(agent.session.id, exec.signal);
      check(exec);
      if (
        args.provider &&
        !catalog.groups.some((group) => group.id === args.provider) &&
        !catalog.failures.some((failure) => failure.id === args.provider)
      )
        throw new Error('Unknown model provider');
      return {
        current,
        default: catalog.default,
        groups: catalog.groups
          .filter((group) => args.provider === undefined || group.id === args.provider)
          .map(({ id, name, models }) => ({
            id,
            name,
            models: models.map(({ id, name, description, reasoning }) => ({
              id,
              name,
              description,
              reasoning,
            })),
          })),
        failures: catalog.failures.filter(
          (failure) => args.provider === undefined || failure.id === args.provider,
        ),
      };
    },
  );
}
