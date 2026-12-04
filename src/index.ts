import { type CodeGraphOmpConfig, DEFAULT_CONFIG, loadConfig } from "./config";
import { closeDaemonConnections } from "./daemon-client";
import { createGraphDbStore } from "./db";
import {
  countLinesFast,
  formatFindAugmentation,
  formatGrepAugmentation,
  formatReadAugmentation,
  normalizeRepoRelativePath,
} from "./formatters";
import { evaluateEditGuardrail } from "./guardrail";
import { SessionLedger } from "./ledger";
import type { OmpExtensionAPI, OmpToolContext } from "./omp-types";
import { createSyncCoordinator, probeCodeGraphVersion, resolveCodeGraphCli } from "./sync";
import { registerCodeGraphTools } from "./tools";
export default function codegraphOmpExtension(pi: OmpExtensionAPI): void {
  pi.setLabel("CodeGraph OMP");

  const ledger = new SessionLedger();
  const dbStore = createGraphDbStore();
  const syncCoordinator = createSyncCoordinator();
  let config: CodeGraphOmpConfig = { ...DEFAULT_CONFIG };
  let cliCommand: string | null = null;
  let cliChecked = false;
  let workspaceActive = false;
  let sessionGeneration = 0;
  let beforeAgentStartGeneration = 0;
  const refreshConfigAndCli = async (
    cwd: string,
    ctx?: OmpToolContext,
    isStale?: () => boolean,
  ): Promise<void> => {
    const generation = sessionGeneration;
    const loaded = loadConfig({ cwd });
    config = loaded.config;
    for (const warning of loaded.warnings) {
      pi.logger.warn(`[codegraph-omp] ${warning}`);
    }
    if (!config.enabled) {
      cliCommand = null;
      cliChecked = true;
      workspaceActive = false;
      return;
    }

    const cli = await resolveCodeGraphCli({ configuredBin: config.codegraphBin, eagerProbe: false });
    if (generation !== sessionGeneration || isStale?.()) return;
    cliChecked = true;
    if (cli.kind === "available") {
      cliCommand = cli.command;
      return;
    }

    cliCommand = null;
    workspaceActive = false;
    if (ledger.markWarnedMissingCli()) {
      const notice = `codegraph-omp inactive (${cli.reason}). Install @colbymchenry/codegraph to enable AST augmentation.`;
      pi.logger.info(`[codegraph-omp] ${notice}`);
      ctx?.ui?.notify?.(notice, "info");
    }
  };

  registerCodeGraphTools(pi, {
    getConfig: () => config,
    getCliCommand: () => cliCommand,
    ledger,
    store: dbStore,
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionGeneration++;
    ledger.reset();
    cliChecked = false;
    workspaceActive = false;
    await refreshConfigAndCli(ctx.cwd, ctx);
  });

  pi.on("session_clear", async () => {
    sessionGeneration++;
    ledger.reset();
    syncCoordinator.dispose();
    dbStore.closeAll();
  });

  pi.on("session_switch", async (_event, ctx) => {
    sessionGeneration++;
    ledger.reset();
    syncCoordinator.dispose();
    dbStore.closeAll();
    cliChecked = false;
    workspaceActive = false;
    await refreshConfigAndCli(ctx.cwd, ctx);
  });

  pi.on("session_shutdown", async () => {
    sessionGeneration++;
    ledger.reset();
    syncCoordinator.dispose();
    dbStore.closeAll();
    closeDaemonConnections();
    workspaceActive = false;
  });

  const HANDLER_BUDGET_MS = 25_000;

  pi.on("before_agent_start", async (_event, ctx) => {
    let budgetTimer: Timer | undefined;
    const generation = sessionGeneration;
    const agentStartGen = ++beforeAgentStartGeneration;
    let timedOut = false;
    const isStale = () =>
      timedOut || generation !== sessionGeneration || agentStartGen !== beforeAgentStartGeneration;
    const run = async (): Promise<void> => {
      if (!cliChecked) {
        await refreshConfigAndCli(ctx.cwd, ctx, isStale);
        if (isStale()) return;
      }
      if (!config.enabled || !cliCommand) {
        workspaceActive = false;
        return;
      }

      const sync = await syncCoordinator.awaitPreRequestSync({
        cwd: ctx.cwd,
        config,
        cliCommand,
        dirtySinceLastSync: ledger.dirtySinceLastSync,
        store: dbStore,
      });
      if (isStale()) return;
      if (sync.kind === "fresh" || sync.kind === "initialized" || sync.kind === "synced") {
        ledger.clearDirty();
        workspaceActive = true;
      } else if (sync.kind === "skipped") {
        workspaceActive = false;
      } else {
        if (!sync.error.startsWith("Timed out after ")) {
          const probe = await probeCodeGraphVersion(cliCommand);
          if (isStale()) return;
          if (!probe.ok) {
            const failedCmd = cliCommand;
            cliCommand = null;
            workspaceActive = false;
            if (ledger.markWarnedMissingCli()) {
              const notice = `codegraph-omp inactive (Failed to execute '${failedCmd} --version': ${probe.error ?? "unknown error"}). Install @colbymchenry/codegraph to enable AST augmentation.`;
              pi.logger.info(`[codegraph-omp] ${notice}`);
              ctx?.ui?.notify?.(notice, "info");
            }
            return;
          }
        }
        pi.logger.warn(`[codegraph-omp] Pre-Request Sync failed (${sync.error}); proceeding fail-open.`);
        workspaceActive = dbStore.hasActiveNodes(ctx.cwd);
      }
    };

    try {
      const { promise: budgetPromise, resolve: resolveBudget } = Promise.withResolvers<"budget-exceeded">();
      budgetTimer = setTimeout(() => resolveBudget("budget-exceeded"), HANDLER_BUDGET_MS);
      budgetTimer.unref?.();
      const outcome = await Promise.race([run().then(() => "done" as const), budgetPromise]);
      if (outcome === "budget-exceeded") {
        timedOut = true;
        pi.logger.warn(`[codegraph-omp] before_agent_start exceeded ${HANDLER_BUDGET_MS}ms budget; proceeding fail-open.`);
        if (generation === sessionGeneration && agentStartGen === beforeAgentStartGeneration) {
          workspaceActive = dbStore.hasActiveNodes(ctx.cwd);
        }
      }
    } catch (err) {
      pi.logger.warn(`[codegraph-omp] before_agent_start error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(budgetTimer);
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      if (!config.enabled || !workspaceActive) return;
      if (event.toolName !== "edit" && event.toolName !== "ast_edit") return;

      const evalRes = dbStore.withActive(ctx.cwd, (db) =>
        evaluateEditGuardrail({
          db,
          cwd: ctx.cwd,
          toolName: event.toolName,
          input: event.input,
          mode: config.guardrailMode,
          ledger,
          maxCallers: config.maxCallers,
        }),
      );
      if (!evalRes) return;
      if (evalRes.block) {
        return { block: true, reason: evalRes.reason ?? "Blocked by CodeGraph Impact Guardrail" };
      }
      if (evalRes.additionalContext) {
        return { additionalContext: evalRes.additionalContext };
      }
    } catch (err) {
      // Fail-open: never allow an unexpected exception to trip OMP's fail-closed tool_call guard
      pi.logger.warn(`[codegraph-omp] tool_call skipped: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    try {
      if (!config.enabled) return;

      if ((event.toolName === "edit" || event.toolName === "ast_edit" || event.toolName === "write") && !event.isError) {
        ledger.markDirty();
        if (workspaceActive && cliCommand) {
          syncCoordinator.schedulePostEditSync(
            {
              cwd: ctx.cwd,
              config,
              cliCommand,
              dirtySinceLastSync: true,
              store: dbStore,
            },
            (outcome) => {
              if (outcome.kind === "fresh" || outcome.kind === "synced" || outcome.kind === "initialized") {
                ledger.clearDirty();
                workspaceActive = true;
              }
            },
          );
        }
        return;
      }

      if (event.toolName === "read" && !event.isError) {
        const rawPath = typeof event.input.path === "string" ? event.input.path : "";
        const relPath = normalizeRepoRelativePath(ctx.cwd, rawPath);
        if (!relPath) return;
        ledger.markFileInspected(relPath);

        if (!workspaceActive) return;
        const firstText = event.content.find((c) => c.type === "text" && typeof c.text === "string")?.text ?? "";
        const lineCount = countLinesFast(firstText);
        const aug = dbStore.withActive(ctx.cwd, (db) =>
          formatReadAugmentation({ db, relPath, lineCount, config, ledger }),
        );
        if (aug) return { additionalContext: aug };
        return;
      }

      if (!workspaceActive) return;

      if (event.toolName === "grep" && !event.isError) {
        const pattern = typeof event.input.pattern === "string" ? event.input.pattern : "";
        if (!pattern) return;
        const aug = dbStore.withActive(ctx.cwd, (db) =>
          formatGrepAugmentation({ db, pattern, config }),
        );
        if (aug) return { additionalContext: aug };
        return;
      }

      if (event.toolName === "find") {
        const aug = dbStore.withActive(ctx.cwd, (db) =>
          formatFindAugmentation({
            db,
            input: event.input,
            details: event.details,
            isError: event.isError,
            config,
          }),
        );
        if (aug) return { additionalContext: aug };
      }
    } catch (err) {
      pi.logger.warn(`[codegraph-omp] tool_result skipped: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  });
}
