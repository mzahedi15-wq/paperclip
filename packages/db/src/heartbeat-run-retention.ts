import postgres from "postgres";

export interface TrimHeartbeatRunResultJsonOptions {
  connectionString: string;
  olderThanHours?: number;
  now?: Date;
}

export interface TrimHeartbeatRunResultJsonResult {
  olderThanHours: number;
  cutoffAt: string;
  matchedRows: number;
  trimmedRows: number;
  reclaimedBytes: number;
}

function normalizeOlderThanHours(value: number | undefined): number {
  const candidate = value ?? 72;
  if (!Number.isInteger(candidate) || candidate < 1) {
    throw new Error(`Invalid retention window '${String(candidate)}'. Use a positive integer hour value.`);
  }
  return candidate;
}

export async function trimHeartbeatRunResultJson(
  options: TrimHeartbeatRunResultJsonOptions,
): Promise<TrimHeartbeatRunResultJsonResult> {
  const olderThanHours = normalizeOlderThanHours(options.olderThanHours);
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - olderThanHours * 60 * 60 * 1000);
  const sql = postgres(options.connectionString, { max: 1, onnotice: () => {} });

  try {
    const rows = await sql<{
      matched_count: number;
      trimmed_count: number;
      reclaimed_bytes: string | number;
    }[]>`
      WITH candidates AS (
        SELECT
          id,
          pg_column_size(result_json) AS result_bytes
        FROM heartbeat_runs
        WHERE result_json IS NOT NULL
          AND COALESCE(finished_at, started_at, created_at) < ${cutoff.toISOString()}
      ),
      updated AS (
        UPDATE heartbeat_runs
        SET result_json = NULL
        WHERE id IN (SELECT id FROM candidates)
        RETURNING id
      )
      SELECT
        (SELECT COUNT(*)::int FROM candidates) AS matched_count,
        (SELECT COUNT(*)::int FROM updated) AS trimmed_count,
        COALESCE((SELECT SUM(result_bytes) FROM candidates), 0)::text AS reclaimed_bytes
    `;

    const summary = rows[0];
    const trimmedRows = summary?.trimmed_count ?? 0;

    if (trimmedRows > 0) {
      await sql.unsafe("VACUUM (ANALYZE) heartbeat_runs");
    }

    return {
      olderThanHours,
      cutoffAt: cutoff.toISOString(),
      matchedRows: summary?.matched_count ?? 0,
      trimmedRows,
      reclaimedBytes: Number(summary?.reclaimed_bytes ?? 0),
    };
  } finally {
    await sql.end();
  }
}
