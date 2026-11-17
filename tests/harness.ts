import type { OmpExtensionAPI, OmpRegisteredTool, OmpToolContext } from "../src/omp-types";

export interface OmpTestHarness {
  api: OmpExtensionAPI;
  handlers: Map<string, Array<(ev: unknown, ctx: OmpToolContext) => Promise<unknown>>>;
  tools: Map<string, OmpRegisteredTool>;
  notices: string[];
  logs: { info: string[]; warn: string[]; error: string[]; debug: string[] };
  emit: (event: string, payload: unknown, ctx: OmpToolContext) => Promise<unknown>;
}

export function createOmpHarness(): OmpTestHarness {
  const handlers = new Map<string, Array<(ev: unknown, ctx: OmpToolContext) => Promise<unknown>>>();
  const tools = new Map<string, OmpRegisteredTool>();
  const notices: string[] = [];
  const logs = { info: [] as string[], warn: [] as string[], error: [] as string[], debug: [] as string[] };
  const primitive = (kind: "string" | "number") => () => ({
    kind,
    describe: () => ({ kind, optional: () => ({ kind, isOptional: true }) }),
    optional: () => ({ kind, isOptional: true, describe: () => ({ kind, isOptional: true }) }),
  });

  const fakeZod = {
    object: (shape: Record<string, unknown>) => ({ kind: "object", shape }),
    string: primitive("string"),
    number: primitive("number"),
  };

  const api: OmpExtensionAPI = {
    zod: fakeZod as unknown as OmpExtensionAPI["zod"],
    logger: {
      info: (m) => logs.info.push(m),
      warn: (m) => logs.warn.push(m),
      error: (m) => logs.error.push(m),
      debug: (m) => logs.debug.push(m),
    },
    setLabel: () => {},
    on: ((event: string, handler: (ev: unknown, ctx: OmpToolContext) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(async (ev, ctx) => handler(ev, ctx));
      handlers.set(event, list);
    }) as OmpExtensionAPI["on"],
    registerTool: (tool) => {
      tools.set(tool.name, tool);
    },
  };

  async function emit(event: string, payload: unknown, ctx: OmpToolContext): Promise<unknown> {
    let last: unknown;
    for (const h of handlers.get(event) ?? []) {
      const res = await h(payload, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  }

  return { api, handlers, tools, notices, logs, emit };
}
