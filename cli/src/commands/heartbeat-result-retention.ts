import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  trimHeartbeatRunResultJson,
  type TrimHeartbeatRunResultJsonResult,
} from "@paperclipai/db";
import { loadPaperclipEnvFile } from "../config/env.js";
import { readConfig, resolveConfigPath } from "../config/store.js";
import { printPaperclipCliBanner } from "../utils/banner.js";

type HeartbeatResultRetentionOptions = {
  config?: string;
  dataDir?: string;
  olderThanHours?: number;
  json?: boolean;
};

export type HeartbeatResultRetentionCommandResult = TrimHeartbeatRunResultJsonResult & {
  configPath: string;
  connectionSource: string;
};

function resolveConnectionString(configPath?: string): { value: string; source: string } | null {
  const envUrl = process.env.DATABASE_URL?.trim();
  if (envUrl) return { value: envUrl, source: "DATABASE_URL" };

  const config = readConfig(configPath);
  if (config?.database.mode === "postgres" && config.database.connectionString?.trim()) {
    return { value: config.database.connectionString.trim(), source: "config.database.connectionString" };
  }

  if (config?.database.mode === "embedded-postgres") {
    const port = config.database.embeddedPostgresPort ?? 54329;
    return {
      value: `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`,
      source: `embedded-postgres@${port}`,
    };
  }

  return null;
}

export async function trimHeartbeatResultsInConfig(
  options: Pick<HeartbeatResultRetentionOptions, "config" | "olderThanHours">,
): Promise<HeartbeatResultRetentionCommandResult> {
  const configPath = resolveConfigPath(options.config);
  loadPaperclipEnvFile(configPath);

  const connection = resolveConnectionString(configPath);
  if (!connection) {
    throw new Error("Could not resolve database connection for heartbeat result retention cleanup.");
  }

  const result = await trimHeartbeatRunResultJson({
    connectionString: connection.value,
    olderThanHours: options.olderThanHours,
  });

  return {
    ...result,
    configPath,
    connectionSource: connection.source,
  };
}

export async function heartbeatTrimResultsCommand(
  options: HeartbeatResultRetentionOptions,
): Promise<void> {
  printPaperclipCliBanner();
  p.intro(pc.bgCyan(pc.black(" paperclip heartbeat:trim-results ")));

  const spinner = p.spinner();
  spinner.start("Clearing stale heartbeat result payloads...");
  try {
    const result = await trimHeartbeatResultsInConfig(options);
    spinner.stop(
      `Trimmed ${result.trimmedRows} run(s) and reclaimed ${result.reclaimedBytes} byte(s) of result_json storage.`,
    );

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    p.log.message(pc.dim(`Config: ${result.configPath}`));
    p.log.message(pc.dim(`Connection source: ${result.connectionSource}`));
    p.log.message(pc.dim(`Retention window: ${result.olderThanHours} hour(s)`));
    p.log.message(pc.dim(`Cutoff: ${result.cutoffAt}`));
    p.outro(pc.green("Heartbeat retention cleanup completed."));
  } catch (error) {
    spinner.stop(pc.red("Heartbeat retention cleanup failed."));
    throw error;
  }
}
