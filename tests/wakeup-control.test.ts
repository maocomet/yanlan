import { it, expect, vi } from "vitest";
import {
  GenerationAbortService,
  type GenerationAbortDeps,
} from "../src/chat/abort.js";
import { GenerationRunRegistry } from "../src/chat/run-registry.js";
import type { ChatRuntime } from "../src/runtime/interface.js";
it("another instance winning terminal CAS does not prevent the owning wakeup handle from stopping", async () => {
  const registry = new GenerationRunRegistry(),
    controller = new AbortController(),
    abort = vi.fn(async () => "aborted" as const);
  registry.register("fixture", { abort } as unknown as ChatRuntime, controller);
  const service = new GenerationAbortService({
    generationRepo: {
      findById: async () => ({
        id: "fixture",
        status: "aborted",
        runtimeSnapshot: { wakeup: { runId: "fictional" } },
      }),
    },
    runRegistry: registry,
  } as unknown as GenerationAbortDeps);
  await service.cancelWakeup("fixture");
  expect(controller.signal.aborted).toBe(true);
  expect(abort).toHaveBeenCalledOnce();
  expect(registry.size()).toBe(0);
});
it("wake-specific late cancellation does not touch an ordinary completed generation", async () => {
  const registry = new GenerationRunRegistry(),
    controller = new AbortController(),
    abort = vi.fn();
  registry.register(
    "ordinary",
    { abort } as unknown as ChatRuntime,
    controller,
  );
  const service = new GenerationAbortService({
    generationRepo: {
      findById: async () => ({
        id: "ordinary",
        status: "completed",
        runtimeSnapshot: {},
      }),
    },
    runRegistry: registry,
  } as unknown as GenerationAbortDeps);
  await service.cancelWakeup("ordinary");
  expect(controller.signal.aborted).toBe(false);
  expect(abort).not.toHaveBeenCalled();
});
