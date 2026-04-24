import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  startEmbeddedPostgresTestDatabase,
  getEmbeddedPostgresTestSupport,
} from "./index.js";
import { trimHeartbeatRunResultJson } from "./heartbeat-run-retention.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat retention tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("trimHeartbeatRunResultJson", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-retention-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("nulls stale result_json payloads without touching the rest of the row", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const now = new Date("2026-04-24T12:00:00.000Z");
    const staleCreatedAt = new Date("2026-04-20T08:00:00.000Z");
    const staleFinishedAt = new Date("2026-04-20T09:00:00.000Z");
    const recentCreatedAt = new Date("2026-04-24T09:00:00.000Z");
    const recentFinishedAt = new Date("2026-04-24T09:30:00.000Z");
    const staleRunId = randomUUID();
    const recentRunId = randomUUID();
    const alreadyTrimmedRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Retention Bot",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(heartbeatRuns).values([
      {
        id: staleRunId,
        companyId,
        agentId,
        status: "succeeded",
        createdAt: staleCreatedAt,
        updatedAt: staleCreatedAt,
        startedAt: staleCreatedAt,
        finishedAt: staleFinishedAt,
        resultJson: {
          summary: "stale",
          payload: "x".repeat(8_192),
        },
        usageJson: {
          inputTokens: 12,
          outputTokens: 34,
        },
        stdoutExcerpt: "stdout-still-here",
        stderrExcerpt: "stderr-still-here",
        error: "kept-for-audit",
      },
      {
        id: recentRunId,
        companyId,
        agentId,
        status: "succeeded",
        createdAt: recentCreatedAt,
        updatedAt: recentCreatedAt,
        startedAt: recentCreatedAt,
        finishedAt: recentFinishedAt,
        resultJson: {
          summary: "recent",
          payload: "y".repeat(2_048),
        },
        stdoutExcerpt: "recent-stdout",
      },
      {
        id: alreadyTrimmedRunId,
        companyId,
        agentId,
        status: "failed",
        createdAt: staleCreatedAt,
        updatedAt: staleCreatedAt,
        startedAt: staleCreatedAt,
        finishedAt: staleFinishedAt,
        resultJson: null,
        stdoutExcerpt: "already-null",
      },
    ]);

    const firstPass = await trimHeartbeatRunResultJson({
      connectionString: tempDb!.connectionString,
      olderThanHours: 72,
      now,
    });

    expect(firstPass).toMatchObject({
      olderThanHours: 72,
      matchedRows: 1,
      trimmedRows: 1,
    });
    expect(firstPass.reclaimedBytes).toBeGreaterThan(0);

    const staleRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, staleRunId))
      .then((rows) => rows[0]);
    const recentRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, recentRunId))
      .then((rows) => rows[0]);

    expect(staleRun?.resultJson).toBeNull();
    expect(staleRun?.usageJson).toEqual({
      inputTokens: 12,
      outputTokens: 34,
    });
    expect(staleRun?.stdoutExcerpt).toBe("stdout-still-here");
    expect(staleRun?.stderrExcerpt).toBe("stderr-still-here");
    expect(staleRun?.error).toBe("kept-for-audit");
    expect(staleRun?.updatedAt?.toISOString()).toBe(staleCreatedAt.toISOString());

    expect(recentRun?.resultJson).toEqual({
      summary: "recent",
      payload: "y".repeat(2_048),
    });

    const secondPass = await trimHeartbeatRunResultJson({
      connectionString: tempDb!.connectionString,
      olderThanHours: 72,
      now,
    });

    expect(secondPass).toMatchObject({
      olderThanHours: 72,
      matchedRows: 0,
      trimmedRows: 0,
      reclaimedBytes: 0,
    });
  });

  it("rejects a non-positive retention window", async () => {
    await expect(
      trimHeartbeatRunResultJson({
        connectionString: "postgres://paperclip:paperclip@127.0.0.1:54329/paperclip",
        olderThanHours: 0,
      }),
    ).rejects.toThrow("Invalid retention window");
  });
});
