import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const CORRECTION_RE =
  /以后|下次|不要|别再|记住|偏好|格式|每次|改为|加上|去掉|不够|不对|太长|太短|风格/;
const COMMAND_PREFIX_RE = /^\/(?:metrics|status|evolution|undo|help|reset|mode|intel|paper|video)\b/i;

function clip(s, max = 300) {
  const str = String(s ?? "").replace(/\s+/g, " ").trim();
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

function stripOverridePrefix(s) {
  return String(s ?? "")
    .replace(/^\/(?:local|ds|deepseek|think|gemini)\s+/i, "")
    .trim();
}

/**
 * 仅从 telemetry.db 提取真实交互信号（严禁读取 data/notes、早报或外部论文）。
 */
export function extractSignals(dbPath, hours = 24) {
  if (!fs.existsSync(dbPath)) {
    return {
      windowHours: hours,
      sinceIso: new Date(Date.now() - hours * 3600 * 1000).toISOString(),
      misroutes: [],
      userCorrections: [],
      toolErrors: [],
      failedCrons: [],
      recentCommits: [],
    };
  }

  const sinceIso = new Date(Date.now() - Math.max(1, hours) * 3600 * 1000).toISOString();
  const db = new DatabaseSync(dbPath, { readOnly: true });

  try {
    // 1. 路由误判记录 + 120s 内紧随其后的手动覆盖目标槽位
    const misrouteRows = db
      .prepare(
        `SELECT id, ts, chat_id, input_preview, routed_slot, physical_model, route_reason
         FROM traces
         WHERE ts >= ? AND misroute_flag = 1
         ORDER BY ts DESC, id DESC
         LIMIT 20`,
      )
      .all(sinceIso);

    const findFollowUp = db.prepare(
      `SELECT routed_slot, physical_model, ts
       FROM traces
       WHERE chat_id = ? AND kind = 'chat' AND is_manual_override = 1
         AND ts >= ? AND ts <= ?
       ORDER BY ts ASC, id ASC
       LIMIT 1`,
    );

    const misroutes = misrouteRows.map((r) => {
      const upperIso = new Date(Date.parse(String(r.ts)) + 120_000).toISOString();
      const follow = findFollowUp.get(String(r.chat_id), String(r.ts), upperIso);
      const targetSlot = follow?.routed_slot ? String(follow.routed_slot) : null;
      return {
        id: Number(r.id),
        ts: String(r.ts),
        chatId: String(r.chat_id),
        input: clip(stripOverridePrefix(r.input_preview), 240),
        originalSlot: String(r.routed_slot ?? ""),
        originalModel: String(r.physical_model ?? ""),
        targetSlot,
        targetModel: follow?.physical_model ? String(follow.physical_model) : null,
      };
    });

    // 2. 用户纠偏/偏好表达或对话报错（最多检查最近 40 条 chat）
    const chatRows = db
      .prepare(
        `SELECT id, ts, chat_id, input_preview, output_preview, status, error_msg, physical_model
         FROM traces
         WHERE ts >= ? AND kind = 'chat'
         ORDER BY ts DESC, id DESC
         LIMIT 40`,
      )
      .all(sinceIso);

    const userCorrections = [];
    for (const r of chatRows) {
      const rawInput = String(r.input_preview ?? "").trim();
      if (!rawInput || COMMAND_PREFIX_RE.test(rawInput)) continue;
      const isErr = r.status === "error";
      const hasCorrectionHint = CORRECTION_RE.test(rawInput);
      if (isErr || hasCorrectionHint) {
        userCorrections.push({
          id: Number(r.id),
          ts: String(r.ts),
          reason: isErr ? "chat_error" : "correction_hint",
          input: clip(stripOverridePrefix(rawInput), 280),
          outputPreview: clip(r.output_preview, 180),
          errorMsg: r.error_msg ? clip(r.error_msg, 240) : null,
          model: String(r.physical_model ?? ""),
        });
      }
    }

    // 3. 工具报错聚合
    const toolErrRows = db
      .prepare(
        `SELECT tool_name, COUNT(*) AS cnt, MAX(ts) AS last_ts,
                (SELECT tc2.error_preview FROM tool_calls tc2
                 WHERE tc2.tool_name = tool_calls.tool_name AND tc2.is_error = 1 AND tc2.ts >= ?
                 ORDER BY tc2.ts DESC, tc2.id DESC LIMIT 1) AS last_error
         FROM tool_calls
         WHERE ts >= ? AND is_error = 1
         GROUP BY tool_name
         ORDER BY cnt DESC
         LIMIT 15`,
      )
      .all(sinceIso, sinceIso);

    const toolErrors = toolErrRows.map((r) => ({
      toolName: String(r.tool_name),
      errorCount: Number(r.cnt),
      lastTs: String(r.last_ts ?? ""),
      lastError: clip(r.last_error, 260),
    }));

    // 4. 定时任务失败记录
    const failedCronRows = db
      .prepare(
        `SELECT id, job_id, skill_name, started_at, duration_ms, summary_or_error
         FROM cron_runs
         WHERE started_at >= ? AND status = 'error'
         ORDER BY id DESC
         LIMIT 15`,
      )
      .all(sinceIso);

    const failedCrons = failedCronRows.map((r) => ({
      id: Number(r.id),
      jobId: String(r.job_id),
      skillName: String(r.skill_name),
      startedAt: String(r.started_at),
      durationMs: Number(r.duration_ms ?? 0),
      error: clip(r.summary_or_error, 300),
    }));

    // 5. 最近 5 次自进化提交
    const commitRows = db
      .prepare(
        `SELECT commit_hash, ts, author_trigger, changed_files, summary
         FROM evolution_commits
         ORDER BY ts DESC
         LIMIT 5`,
      )
      .all();

    const recentCommits = commitRows.map((r) => ({
      commitHash: String(r.commit_hash),
      ts: String(r.ts),
      authorTrigger: String(r.author_trigger),
      changedFiles: String(r.changed_files ?? "[]"),
      summary: String(r.summary ?? ""),
    }));

    return {
      windowHours: hours,
      sinceIso,
      misroutes,
      userCorrections,
      toolErrors,
      failedCrons,
      recentCommits,
    };
  } finally {
    db.close();
  }
}

function getFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function main() {
  const args = process.argv.slice(2);
  const projectRoot = process.env.AGENT_PROJECT_ROOT ?? process.cwd();
  const dataDir = process.env.AGENT_DATA_DIR ?? path.join(projectRoot, "data");
  const dbPath = getFlagValue(args, "--db") ?? path.join(dataDir, "telemetry.db");
  const hoursRaw = Number(getFlagValue(args, "--hours") ?? 24);
  const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 24;

  const signals = extractSignals(dbPath, hours);
  console.log(JSON.stringify(signals, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
