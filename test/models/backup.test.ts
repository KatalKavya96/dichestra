import { expect, it } from "vitest";
import { Budget } from "../../src/budget/budget.js";
import { modelWithin } from "../../src/budget/spending.js";
import { type Switch, withBackup } from "../../src/models/backup.js";
import type { Message } from "../../src/models/types.js";
import { scriptedModel } from "../coordinator/helpers.js";

const ask = { system: "", tools: [] };
const user = (text: string): Message => ({ role: "user", blocks: [{ type: "text", text }] });

it("continues with another vendor's model, without the first one's private parts", async () => {
  const blocks = [{ type: "text" as const, text: "Looking" }];
  const native = { signed: "by the first vendor" };
  const first = scriptedModel([{ message: { role: "assistant", blocks, native } }]);
  const second = scriptedModel(["Going on", "Done"]);
  const changes: Switch[] = [];
  const model = withBackup({ ...first.model, id: "a/one" }, { ...second.model, id: "b/two" }, (c) =>
    changes.push(c),
  );
  const start = [user("go")];
  const { message } = await model.complete({ ...ask, messages: start });
  expect(message.native).toBe(native);
  const messages = [...start, message, user("more")];
  await model.complete({ ...ask, messages });
  expect(second.seen[0]).toEqual([user("go"), { role: "assistant", blocks }, user("more")]);
  expect(changes).toEqual([
    { from: "a/one", to: "b/two", reason: expect.stringContaining("ran out of replies") },
  ]);
  // It does not go back, which would mean reading everything again.
  await model.complete({ ...ask, messages });
  expect([first.seen.length, second.seen.length, model.id]).toEqual([2, 2, "b/two"]);
});

it("does not switch when the user stops it or the money is gone", async () => {
  const backup = scriptedModel(["No"]);
  const failing = { id: "a/one", complete: () => Promise.reject(new Error("aborted")) };
  const noSwitch = () => expect.unreachable();
  const messages = [user("go")];
  const signal = AbortSignal.abort();
  await expect(
    withBackup(failing, backup.model, noSwitch).complete({ ...ask, messages, signal }),
  ).rejects.toThrow("aborted");
  const price = { input: 1, output: 10 };
  const poor = modelWithin(failing, { budget: new Budget(0.001), priceOf: () => price });
  await expect(
    withBackup(poor, backup.model, noSwitch).complete({ ...ask, messages }),
  ).rejects.toThrow("does not allow more");
  expect(backup.seen).toHaveLength(0);
});
