import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AppConfig } from "./config.js";
import type { TelemetryDB } from "./telemetry-db.js";
import type { GitManager } from "./git-manager.js";
import type { CronRunner } from "./cron-runner.js";
import { getActiveVramTask, isVramLocked } from "./vram-lock.js";

const execFileAsync = promisify(execFile);

const WATCHED_SERVICES = ["ollama", "whisper-svc", "comfyui", "personal-agent"] as const;

async function detectBindHosts(configured: string[]): Promise<string[]> {
  if (configured.length > 0) return configured;
  const hosts = ["127.0.0.1"];
  try {
    const { stdout } = await execFileAsync("tailscale", ["ip", "-4"], { timeout: 3000 });
    const first = stdout
      .split("\n")
      .map((s) => s.trim())
      .find(Boolean);
    if (first && first !== "127.0.0.1") {
      hosts.push(first);
    }
  } catch {
    // 无 tailscale 或未连接时仅监听 127.0.0.1
  }
  return hosts;
}

async function queryServiceStatuses(): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  await Promise.all(
    WATCHED_SERVICES.map(async (name) => {
      try {
        const { stdout } = await execFileAsync("systemctl", ["--user", "is-active", name], {
          timeout: 3000,
        });
        result[name] = stdout.trim() || "unknown";
      } catch (err) {
        const stdout = (err as { stdout?: string })?.stdout;
        result[name] = stdout?.trim() || "inactive";
      }
    }),
  );
  return result;
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function sinceHoursIso(hours: number): string {
  const clamped = Math.min(Math.max(Number.isFinite(hours) ? hours : 24, 1), 24 * 30);
  return new Date(Date.now() - clamped * 3600 * 1000).toISOString();
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Personal Agent · 可观测性看板</title>
<style>
  :root {
    --bg: #0b0f14; --panel: #131922; --border: #232c3b; --text: #e6edf3;
    --muted: #8b949e; --accent: #58a6ff; --ok: #3fb950; --warn: #d29922; --err: #f85149;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.45; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; border-bottom: 1px solid var(--border); background: #0d131a; position: sticky; top: 0; z-index: 10; }
  header h1 { margin: 0; font-size: 16px; font-weight: 600; }
  header .meta { font-size: 12px; color: var(--muted); }
  main { max-width: 1320px; margin: 0 auto; padding: 16px 20px 40px; display: grid; gap: 16px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
  .card .label { font-size: 12px; color: var(--muted); }
  .card .val { font-size: 22px; font-weight: 600; margin-top: 4px; }
  .val.ok { color: var(--ok); } .val.warn { color: var(--warn); } .val.err { color: var(--err); }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 16px; }
  section { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; overflow: hidden; }
  section h2 { margin: 0 0 10px; font-size: 14px; font-weight: 600; display: flex; justify-content: space-between; align-items: center; }
  .services { display: flex; flex-wrap: wrap; gap: 10px; }
  .svc { display: inline-flex; align-items: center; gap: 6px; background: #0d131a; border: 1px solid var(--border); border-radius: 999px; padding: 5px 11px; font-size: 12px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
  .dot.active { background: var(--ok); box-shadow: 0 0 6px var(--ok); }
  .dot.bad { background: var(--err); }
  .bar-row { display: grid; grid-template-columns: 190px 1fr 90px; gap: 8px; align-items: center; margin: 6px 0; font-size: 12px; }
  .bar-track { height: 10px; background: #0d131a; border-radius: 5px; overflow: hidden; border: 1px solid var(--border); }
  .bar-fill { height: 100%; background: linear-gradient(90deg, #1f6feb, #58a6ff); }
  .bar-fill.local { background: linear-gradient(90deg, #238636, #3fb950); }
  .table-wrap { overflow-x: auto; max-height: 360px; overflow-y: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 500; position: sticky; top: 0; background: var(--panel); }
  tr.misroute { background: rgba(210,153,34,0.14); }
  tr.error { background: rgba(248,81,73,0.14); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .tag { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; }
  .tag.ok { background: rgba(63,185,80,0.15); color: var(--ok); }
  .tag.warn { background: rgba(210,153,34,0.2); color: var(--warn); }
  .tag.err { background: rgba(248,81,73,0.2); color: var(--err); }
  .tag.muted { background: rgba(139,148,158,0.15); color: var(--muted); }
  button { background: #1f2937; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 3px 9px; font-size: 11px; cursor: pointer; }
  button:hover { border-color: var(--accent); }
  button.danger { color: var(--err); border-color: rgba(248,81,73,0.4); }
  pre.diff { background: #0d131a; border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-size: 11px; overflow-x: auto; max-height: 320px; white-space: pre-wrap; margin: 10px 0 0; }
  .muted { color: var(--muted); font-size: 12px; }
  svg { width: 100%; height: 150px; display: block; }
  .clip { max-width: 280px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
</head>
<body>
<header>
  <h1>Personal Agent · 可观测性看板</h1>
  <div class="meta">每 15 秒自动刷新 · <span id="updatedAt">--</span> · <button onclick="refreshAll()">立即刷新</button></div>
</header>
<main>
  <section>
    <h2>守护进程与显存锁 <span class="muted" id="vramLockLabel"></span></h2>
    <div class="services" id="services"></div>
  </section>

  <div class="cards" id="kpiCards"></div>

  <div class="grid2">
    <section>
      <h2>模型分流与预估花费 (24h)</h2>
      <div id="modelBars"></div>
    </section>
    <section>
      <h2>GPU 温度 / 显存曲线 (6h) <span class="muted" id="gpuLatest"></span></h2>
      <div id="gpuCharts"></div>
    </section>
  </div>

  <div class="grid2">
    <section>
      <h2>工具健康度排行 (24h)</h2>
      <div class="table-wrap" id="toolTable"></div>
    </section>
    <section>
      <h2>定时任务调度与运行记录</h2>
      <div class="table-wrap" id="scheduleTable" style="margin-bottom:10px"></div>
      <div class="table-wrap" id="cronTable"></div>
    </section>
  </div>

  <section>
    <h2>自进化 Git 提交记录（模式 A）</h2>
    <div class="table-wrap" id="evoTable"></div>
    <div id="diffBox"></div>
  </section>

  <section>
    <h2>最近 50 条交互轨迹 (Traces) <span class="muted">黄底=疑似路由误判 · 红底=错误</span></h2>
    <div class="table-wrap" id="traceTable"></div>
  </section>
</main>
<script>
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtTime = (iso) => iso ? iso.slice(5, 19).replace('T', ' ') : '--';
const fmtCost = (v) => '$' + Number(v || 0).toFixed(4);

function renderLineChart(points, key, color, maxVal, unit) {
  if (!points.length) return '<div class="muted">暂无采样数据（每 60s 采样一次）</div>';
  const w = 520, h = 72, pad = 6;
  const vals = points.map(p => Number(p[key] || 0));
  const hi = Math.max(maxVal, ...vals, 1);
  const step = points.length > 1 ? (w - pad * 2) / (points.length - 1) : 0;
  const coords = vals.map((v, i) => {
    const x = pad + i * step;
    const y = h - pad - (v / hi) * (h - pad * 2);
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  const last = vals[vals.length - 1];
  return '<div class="muted">' + esc(key) + ': <b>' + last.toFixed(0) + ' ' + unit + '</b> (max ' + Math.max(...vals).toFixed(0) + ')</div>' +
    '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
    '<polyline fill="none" stroke="' + color + '" stroke-width="2" points="' + coords + '" />' +
    '</svg>';
}

async function fetchJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function viewDiff(hash) {
  const box = document.getElementById('diffBox');
  box.innerHTML = '<div class="muted">加载 diff ' + esc(hash) + '...</div>';
  try {
    const d = await fetchJson('/api/evolution/' + encodeURIComponent(hash) + '/diff');
    box.innerHTML = '<pre class="diff">' + esc(d.diff || '(empty)') + '</pre>';
  } catch (e) {
    box.innerHTML = '<div class="tag err">加载失败: ' + esc(e.message) + '</div>';
  }
}

async function revertCommit(hash) {
  if (!confirm('确认回滚进化提交 ' + hash + ' ?')) return;
  const r = await fetch('/api/evolution/' + encodeURIComponent(hash) + '/revert', {
    method: 'POST',
    headers: { 'X-PA-Dashboard': '1' }
  });
  const data = await r.json();
  if (!r.ok) {
    alert('回滚失败: ' + (data.error || r.status));
    return;
  }
  alert('已回滚 ' + data.reverted + ' → 新提交 ' + data.newHash);
  refreshAll();
}

async function runScheduleNow(jobId, btn) {
  if (!confirm('确认立即试跑定时任务 ' + jobId + ' ?')) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Running...'; }
  try {
    const r = await fetch('/api/schedules/' + encodeURIComponent(jobId) + '/run', {
      method: 'POST',
      headers: { 'X-PA-Dashboard': '1' }
    });
    const data = await r.json();
    if (!r.ok) {
      alert('试跑失败: ' + (data.error || r.status));
    } else if (data.status === 'error') {
      alert('任务执行报错: ' + (data.error || 'unknown'));
    } else {
      alert('试跑完成 (' + (Number(data.durationMs||0)/1000).toFixed(1) + 's)' + (data.pushed ? '，已推送飞书' : ''));
    }
  } catch (e) {
    alert('请求异常: ' + e.message);
  } finally {
    refreshAll();
  }
}

async function refreshAll() {
  try {
    const [svc, sum, tools, host, schedules, crons, evo, traces] = await Promise.all([
      fetchJson('/api/services'),
      fetchJson('/api/summary?hours=24'),
      fetchJson('/api/tools?hours=24'),
      fetchJson('/api/host?hours=6'),
      fetchJson('/api/schedules'),
      fetchJson('/api/crons'),
      fetchJson('/api/evolution'),
      fetchJson('/api/traces?limit=50'),
    ]);

    document.getElementById('services').innerHTML = Object.entries(svc.services).map(([k, v]) =>
      '<span class="svc"><span class="dot ' + (v === 'active' ? 'active' : 'bad') + '"></span>' + esc(k) + ': <b>' + esc(v) + '</b></span>'
    ).join('');
    document.getElementById('vramLockLabel').textContent = svc.vramLocked
      ? '🔒 VRAM Lock: ' + svc.vramTask
      : '🔓 VRAM 空闲';

    document.getElementById('kpiCards').innerHTML = [
      ['24h 请求数', sum.total, ''],
      ['本地 2080 Ti 分流率', (sum.localShare * 100).toFixed(1) + '%', sum.localShare >= 0.5 ? 'ok' : ''],
      ['预估 API 成本 (USD)', fmtCost(sum.costUsd), ''],
      ['P50 / P95 耗时', (sum.p50Ms/1000).toFixed(1) + 's / ' + (sum.p95Ms/1000).toFixed(1) + 's', ''],
      ['错误数', sum.errors, sum.errors > 0 ? 'err' : 'ok'],
      ['疑似路由误判', sum.misroutes, sum.misroutes > 0 ? 'warn' : 'ok'],
    ].map(([l, v, cls]) => '<div class="card"><div class="label">' + l + '</div><div class="val ' + cls + '">' + esc(v) + '</div></div>').join('');

    const maxCnt = Math.max(1, ...sum.byModel.map(m => m.count));
    document.getElementById('modelBars').innerHTML = sum.byModel.length
      ? sum.byModel.map(m => {
          const pct = Math.max(2, (m.count / maxCnt) * 100);
          const isLocal = m.model.startsWith('ollama/');
          return '<div class="bar-row"><div class="mono clip" title="' + esc(m.model) + '">' + esc(m.model) + '</div>' +
            '<div class="bar-track"><div class="bar-fill ' + (isLocal ? 'local' : '') + '" style="width:' + pct + '%"></div></div>' +
            '<div class="mono">' + m.count + ' · ' + fmtCost(m.costUsd) + '</div></div>';
        }).join('')
      : '<div class="muted">24h 内暂无请求</div>';

    const pts = host.series || [];
    if (pts.length) {
      const last = pts[pts.length - 1];
      document.getElementById('gpuLatest').textContent =
        'RAM ' + (Number(last.ram_used_mib||0)/1024).toFixed(1) + 'G · Disk Free ' + Number(last.disk_free_gb||0).toFixed(1) + 'G';
    }
    document.getElementById('gpuCharts').innerHTML =
      renderLineChart(pts, 'gpu_temp_c', '#f85149', 95, '°C') +
      renderLineChart(pts, 'gpu_mem_mib', '#58a6ff', 11264, 'MiB');

    document.getElementById('toolTable').innerHTML = tools.length
      ? '<table><tr><th>工具</th><th>调用</th><th>错误率</th><th>均耗</th><th>最近错误</th></tr>' +
        tools.map(t => '<tr><td class="mono">' + esc(t.toolName) + '</td><td>' + t.calls + '</td><td>' +
          (t.errors ? '<span class="tag err">' + (t.errorRate*100).toFixed(0) + '%</span>' : '0%') + '</td><td>' +
          (t.avgMs == null ? '-' : t.avgMs + 'ms') + '</td><td class="clip muted">' + esc(t.lastError || '') + '</td></tr>').join('') + '</table>'
      : '<div class="muted">24h 内暂无工具调用</div>';

    const jobList = (schedules && schedules.jobs) || [];
    document.getElementById('scheduleTable').innerHTML = jobList.length
      ? '<table><tr><th>Job ID</th><th>Skill</th><th>Cron</th><th>状态</th><th>操作</th></tr>' +
        jobList.map(j => '<tr><td class="mono">' + esc(j.id) + '</td><td class="mono">' + esc(j.skill) +
          '</td><td class="mono">' + esc(j.cron) + '</td><td>' +
          (j.running ? '<span class="tag warn">running</span>' : (j.enabled ? '<span class="tag ok">enabled</span>' : '<span class="tag muted">off</span>')) +
          '</td><td><button data-job="' + esc(j.id) + '" ' + (j.running ? 'disabled' : '') + ' onclick="runScheduleNow(this.dataset.job, this)">Run Now</button></td></tr>').join('') + '</table>'
      : '<div class="muted">schedules.json 中暂无已配置任务</div>';

    document.getElementById('cronTable').innerHTML = crons.length
      ? '<table><tr><th>任务</th><th>开始时间</th><th>耗时</th><th>状态</th><th>摘要</th></tr>' +
        crons.map(c => '<tr><td class="mono">' + esc(c.job_id) + '</td><td class="mono">' + fmtTime(c.started_at) +
          '</td><td>' + (Number(c.duration_ms||0)/1000).toFixed(1) + 's</td><td><span class="tag ' + (c.status==='ok'?'ok':'err') + '">' +
          esc(c.status) + '</span></td><td class="clip">' + esc(c.summary_or_error || '') + '</td></tr>').join('') + '</table>'
      : '<div class="muted">暂无定时任务运行记录</div>';

    document.getElementById('evoTable').innerHTML = evo.length
      ? '<table><tr><th>Hash</th><th>时间</th><th>说明</th><th>操作</th></tr>' +
        evo.map(e => '<tr><td class="mono">' + esc(e.hash) + '</td><td class="mono">' + fmtTime(e.ts) +
          '</td><td>' + esc(e.summary) + (e.reverted ? ' <span class="tag muted">已回滚</span>' : '') +
          '</td><td><button data-hash="' + esc(e.hash) + '" onclick="viewDiff(this.dataset.hash)">Diff</button>' +
          (e.reverted ? '' : ' <button class="danger" data-hash="' + esc(e.hash) + '" onclick="revertCommit(this.dataset.hash)">Revert</button>') +
          '</td></tr>').join('') + '</table>'
      : '<div class="muted">暂无自进化提交（修改 memory/、.agents/skills/ 或 schedules.json 后自动生成）</div>';

    document.getElementById('traceTable').innerHTML = traces.length
      ? '<table><tr><th>时间</th><th>类型</th><th>模型</th><th>耗时</th><th>成本</th><th>输入</th><th>状态</th></tr>' +
        traces.map(t => {
          const cls = t.status === 'error' ? 'error' : (Number(t.misroute_flag) === 1 ? 'misroute' : '');
          const badge = t.status === 'error' ? '<span class="tag err">err</span>' : (Number(t.misroute_flag) === 1 ? '<span class="tag warn">误判</span>' : '<span class="tag ok">ok</span>');
          return '<tr class="' + cls + '"><td class="mono">' + fmtTime(t.ts) + '</td><td>' + esc(t.kind) +
            '</td><td class="mono clip">' + esc(t.physical_model || '-') + '</td><td>' + (Number(t.duration_ms||0)/1000).toFixed(1) +
            's</td><td class="mono">' + fmtCost(t.cost_usd) + '</td><td class="clip" title="' + esc(t.input_preview || '') + '">' +
            esc(t.input_preview || t.error_msg || '') + '</td><td>' + badge + '</td></tr>';
        }).join('') + '</table>'
      : '<div class="muted">暂无交互轨迹</div>';

    document.getElementById('updatedAt').textContent = new Date().toLocaleTimeString();
  } catch (e) {
    document.getElementById('updatedAt').textContent = '刷新失败: ' + e.message;
  }
}
refreshAll();
setInterval(refreshAll, 15000);
</script>
</body>
</html>`;

export class DashboardServer {
  private servers: http.Server[] = [];
  public boundUrls: string[] = [];

  constructor(
    private readonly config: AppConfig,
    private readonly telemetry: TelemetryDB,
    private readonly git: GitManager,
    private readonly cronRunner?: CronRunner,
  ) {}

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    try {
      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(DASHBOARD_HTML);
        return;
      }

      if (req.method === "GET" && pathname === "/api/summary") {
        const hours = Number(parsedUrl.searchParams.get("hours") ?? 24);
        sendJson(res, 200, this.telemetry.getSummary(sinceHoursIso(hours)));
        return;
      }

      if (req.method === "GET" && pathname === "/api/traces") {
        const limit = Number(parsedUrl.searchParams.get("limit") ?? 50);
        sendJson(res, 200, this.telemetry.getRecentTraces(limit));
        return;
      }

      if (req.method === "GET" && pathname === "/api/tools") {
        const hours = Number(parsedUrl.searchParams.get("hours") ?? 24);
        sendJson(res, 200, this.telemetry.getToolStats(sinceHoursIso(hours)));
        return;
      }

      if (req.method === "GET" && pathname === "/api/host") {
        const hours = Number(parsedUrl.searchParams.get("hours") ?? 6);
        sendJson(res, 200, { series: this.telemetry.getHostSeries(sinceHoursIso(hours)) });
        return;
      }

      if (req.method === "GET" && pathname === "/api/services") {
        const services = await queryServiceStatuses();
        sendJson(res, 200, {
          services,
          vramLocked: isVramLocked(),
          vramTask: getActiveVramTask(),
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/schedules") {
        if (!this.cronRunner) {
          sendJson(res, 200, { jobs: [] });
          return;
        }
        sendJson(res, 200, await this.cronRunner.listJobs());
        return;
      }

      const runMatch = pathname.match(/^\/api\/schedules\/([a-zA-Z0-9._-]+)\/run$/);
      if (req.method === "POST" && runMatch) {
        if (req.headers["x-pa-dashboard"] !== "1") {
          sendJson(res, 403, { error: "Missing X-PA-Dashboard: 1 header" });
          return;
        }
        if (!this.cronRunner) {
          sendJson(res, 503, { error: "CronRunner not enabled" });
          return;
        }
        const result = await this.cronRunner.runNow(runMatch[1]);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && pathname === "/api/crons") {
        sendJson(res, 200, this.telemetry.getCronRuns(50));
        return;
      }

      if (req.method === "GET" && pathname === "/api/evolution") {
        sendJson(res, 200, await this.git.listEvolution(30));
        return;
      }

      const diffMatch = pathname.match(/^\/api\/evolution\/([0-9a-f]{4,40})\/diff$/);
      if (req.method === "GET" && diffMatch) {
        const diff = await this.git.diff(diffMatch[1]);
        sendJson(res, 200, { hash: diffMatch[1], diff });
        return;
      }

      const revertMatch = pathname.match(/^\/api\/evolution\/([0-9a-f]{4,40})\/revert$/);
      if (req.method === "POST" && revertMatch) {
        if (req.headers["x-pa-dashboard"] !== "1") {
          sendJson(res, 403, { error: "Missing X-PA-Dashboard: 1 header" });
          return;
        }
        const result = await this.git.revert(revertMatch[1]);
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  public async start(): Promise<void> {
    const hosts = await detectBindHosts(this.config.dashboardHosts);
    const port = this.config.dashboardPort;

    for (const host of hosts) {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          this.boundUrls.push(`http://${host}:${port}`);
          resolve();
        });
      }).catch((err) => {
        console.error(`[dashboard] failed to bind ${host}:${port}:`, err);
      });
      if (server.listening) this.servers.push(server);
    }

    console.log(`[dashboard] listening on ${this.boundUrls.join(", ") || "(none)"}`);
  }

  public stop(): void {
    for (const s of this.servers) {
      s.close();
    }
    this.servers = [];
  }
}
