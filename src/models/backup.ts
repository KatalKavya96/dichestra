import { BudgetSpent } from "../budget/budget.js";
import { explain } from "./explain.js";
import type { Message, ModelAdapter } from "./types.js";

export interface Switch {
  from: string;
  to: string;
  reason: string;
}

/**
 * A model with another one that takes over in the middle of the conversation if it fails.
 * A model API remembers nothing, so whoever gets the whole conversation can continue it.
 * There is no way back: the first model would have to read everything again without its
 * cache, and might fail again.
 */
export function withBackup(
  first: ModelAdapter,
  backup: ModelAdapter | undefined,
  onSwitch: (change: Switch) => void,
): ModelAdapter {
  if (!backup || backup.id === first.id) return first;
  let current = first;
  /** What only the first model's vendor understands, such as signed reasoning. */
  const foreign = new Set<unknown>();
  const translated = (message: Message): Message =>
    foreign.has(message.native) ? { role: message.role, blocks: message.blocks } : message;

  return {
    get id() {
      return current.id;
    },
    get oneCallAtATime() {
      return current.oneCallAtATime ?? false;
    },
    async complete(request) {
      if (current === first) {
        try {
          const response = await first.complete(request);
          if (response.message.native !== undefined) foreign.add(response.message.native);
          return response;
        } catch (error) {
          // Another model would not make the budget larger.
          if (request.signal?.aborted || error instanceof BudgetSpent) throw error;
          current = backup;
          onSwitch({ from: first.id, to: backup.id, reason: explain(error) });
        }
      }
      return backup.complete({ ...request, messages: request.messages.map(translated) });
    },
  };
}
