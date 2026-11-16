export interface OmpTextContent {
  type: "text";
  text: string;
}

export interface OmpToolContext {
  cwd: string;
  ui?: {
    notify?: (message: string, type?: "info" | "warning" | "error") => void;
  };
}

export interface OmpToolCallEvent {
  type: "tool_call";
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
}

export interface OmpToolCallResult {
  block?: boolean;
  reason?: string;
  input?: Record<string, unknown>;
  additionalContext?: string;
}

export interface OmpToolResultEvent {
  type: "tool_result";
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  content: Array<{ type: string; text?: string }>;
  details: unknown;
  isError: boolean;
}

export interface OmpToolResultReturn {
  content?: OmpTextContent[];
  details?: unknown;
  isError?: boolean;
  additionalContext?: string;
}

export interface OmpToolExecResult {
  content: OmpTextContent[];
  details?: unknown;
  isError?: boolean;
}

export interface OmpRegisteredTool {
  name: string;
  label: string;
  description: string;
  loadMode?: "essential" | "discoverable";
  approval?: "read" | "write" | "exec";
  parameters: unknown;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: OmpToolContext,
  ): Promise<OmpToolExecResult>;
}

export interface OmpZodSchema {
  describe(description: string): OmpZodSchema;
  optional(): OmpZodSchema;
}

export interface OmpZod {
  object(shape: Record<string, OmpZodSchema>): unknown;
  string(): OmpZodSchema;
  number(): OmpZodSchema;
}

export interface OmpLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}

export interface OmpExtensionAPI {
  zod: OmpZod;
  logger: OmpLogger;
  setLabel(label: string): void;
  on(event: "session_start" | "session_clear" | "session_switch" | "session_shutdown", handler: (event: unknown, ctx: OmpToolContext) => Promise<void> | void): void;
  on(event: "before_agent_start", handler: (event: unknown, ctx: OmpToolContext) => Promise<void> | void): void;
  on(event: "tool_call", handler: (event: OmpToolCallEvent, ctx: OmpToolContext) => Promise<OmpToolCallResult | void> | OmpToolCallResult | void): void;
  on(event: "tool_result", handler: (event: OmpToolResultEvent, ctx: OmpToolContext) => Promise<OmpToolResultReturn | void> | OmpToolResultReturn | void): void;
  registerTool(tool: OmpRegisteredTool): void;
}
