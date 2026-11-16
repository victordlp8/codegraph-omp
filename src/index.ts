import { resolveCodeGraphCli } from "./cli";
import { type CodeGraphOmpConfig, DEFAULT_CONFIG, loadConfig } from "./config";
import { openGraphDb } from "./db";
import {
  formatFindAugmentation,
  formatGrepAugmentation,
  formatReadAugmentation,
  normalizeRepoRelativePath,
} from "./formatters";
import { evaluateEditGuardrail } from "./guardrail";
import { SessionLedger } from "./ledger";
import type { OmpExtensionAPI, OmpToolContext } from "./omp-types";
import { runPreRequestSync } from "./sync";
import { registerCodeGraphTools } from "./tools";

export default function codegraphOmpExtension(pi: OmpExtensionAPI): void {
  pi.setLabel("CodeGraph OMP");

  const ledger = new SessionLedger();
  let config: CodeGraphOmpConfig = { ...DEFAULT_CONFIG };
  let cliCommand: string | null = null;
  let cliChecked = false;
  let workspaceActive = false;

  const refreshConfigAndCli = async (cwd: string, ctx?: OmpToolContext): Promise<void> => {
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

    const cli = await resolveCodeGraphCli({ configuredBin: config.codegraphBin });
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
  });

  pi.on("session_start", async (_event, ctx) => {
    ledger.reset();
    cliChecked = false;
    workspaceActive = false;
    await refreshConfigAndCli(ctx.cwd, ctx);
  });

  pi.on("session_clear", async () => {
    ledger.reset();
  });

  pi.on("session_switch", async (_event, ctx) => {
    ledger.reset();
    cliChecked = false;
    workspaceActive = false;
    await refreshConfigAndCli(ctx.cwd, ctx);
  });

  pi.on("session_shutdown", async () => {
    ledger.reset();
    workspaceActive = false;
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    try {
      if (!cliChecked) {
        await refreshConfigAndCli(ctx.cwd, ctx);
      }
      if (!config.enabled || !cliCommand) {
        workspaceActive = false;
        return;
      }

      const sync = await runPreRequestSync({
        cwd: ctx.cwd,
        config,
        cliCommand,
        dirtySinceLastSync: ledger.dirtySinceLastSync,
      });

      if (sync.kind === "fresh" || sync.kind === "initialized" || sync.kind === "synced") {
        ledger.clearDirty();
        workspaceActive = true;
      } else if (sync.kind === "skipped") {
        workspaceActive = false;
      } else {
        pi.logger.warn(`[codegraph-omp] Pre-Request Sync failed (${sync.error}); proceeding fail-open.`);
        const db = openGraphDb(ctx.cwd);
        workspaceActive = db ? db.isActive() : false;
        db?.close();
      }
    } catch (err) {
      pi.logger.warn(`[codegraph-omp] before_agent_start error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      if (!config.enabled || !workspaceActive) return;
      if (event.toolName !== "edit" && event.toolName !== "ast_edit") return;

      const db = openGraphDb(ctx.cwd);
      if (!db) return;
      try {
        if (!db.isActive()) return;
        const evalRes = evaluateEditGuardrail({
          db,
          cwd: ctx.cwd,
          toolName: event.toolName,
          input: event.input,
          mode: config.guardrailMode,
          ledger,
          maxCallers: config.maxCallers,
        });
        if (evalRes.block) {
          return { block: true, reason: evalRes.reason ?? "Blocked by CodeGraph Impact Guardrail" };
        }
        if (evalRes.additionalContext) {
          return { additionalContext: evalRes.additionalContext };
        }
      } finally {
        db.close();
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
        return;
      }

      if (event.toolName === "read" && !event.isError) {
        const rawPath = typeof event.input.path === "string" ? event.input.path : "";
        const relPath = normalizeRepoRelativePath(ctx.cwd, rawPath);
        if (!relPath) return;
        ledger.markFileInspected(relPath);

        if (!workspaceActive) return;
        const db = openGraphDb(ctx.cwd);
        if (!db) return;
        try {
          if (!db.isActive()) return;
          const firstText = event.content.find((c) => c.type === "text" && typeof c.text === "string")?.text ?? "";
          const lineCount = firstText.length > 0 ? firstText.split(/\r?\n/).length : 0;
          const aug = formatReadAugmentation({ db, relPath, lineCount, config, ledger });
          if (aug) return { additionalContext: aug };
        } finally {
          db.close();
        }
        return;
      }

      if (!workspaceActive) return;

      if (event.toolName === "grep" && !event.isError) {
        const pattern = typeof event.input.pattern === "string" ? event.input.pattern : "";
        if (!pattern) return;
        const db = openGraphDb(ctx.cwd);
        if (!db) return;
        try {
          if (!db.isActive()) return;
          const aug = formatGrepAugmentation({ db, pattern, config });
          if (aug) return { additionalContext: aug };
        } finally {
          db.close();
        }
        return;
      }

      if (event.toolName === "find") {
        const db = openGraphDb(ctx.cwd);
        if (!db) return;
        try {
          if (!db.isActive()) return;
          const aug = formatFindAugmentation({
            db,
            input: event.input,
            details: event.details,
            isError: event.isError,
            config,
          });
          if (aug) return { additionalContext: aug };
        } finally {
          db.close();
        }
      }
    } catch (err) {
      pi.logger.warn(`[codegraph-omp] tool_result skipped: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
  });
}
