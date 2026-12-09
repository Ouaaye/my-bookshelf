// E2E 端口守卫：保证 8752 只被“我们自己”的 e2e 实例占用。
//
// 为什么端口不能换：页面是纯静态构建，浏览器存储（localStorage / IndexedDB /
// Cache Storage / Service Worker）按 origin 隔离，origin = 协议 + 主机 + 端口。
// 换端口就是换 origin，同一份沙箱账本会在两个端口看到两套数据。
// 所以端口固定 8752，只修“孤儿进程”，不做换端口兜底。
//
// 判定规则（宁可停下，也不误杀）：
//   是 e2e 实例  = 命令行含 src/server/index.js 且 --data-dir 指向 .sandbox/e2e
//   其他一切占用 = 不杀，报错停下，让人来看
//
// 用法：
//   node scripts/e2e-port-guard.mjs            # 回收本项目 e2e 孤儿；被别的实例占用则退出 1
//   node scripts/e2e-port-guard.mjs --dry-run  # 只报告判断结果，不做任何结束动作

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PORT = 8752;
const E2E_DATA_DIR = /--data-dir(?:\s+|=)["']?[.\w]*[\\/]?\.sandbox[\\/]e2e["']?/i;
const SERVER_SCRIPT = /src[\\/]server[\\/]index\.js/i;

function ps(command) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command',
      `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
}

function netstatListeners(port = PORT) {
  let out;
  try {
    out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
  const pids = [];
  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 5 && parts[0].toUpperCase() === 'TCP'
      && parts[1].endsWith(`:${port}`) && parts[3].toUpperCase() === 'LISTENING'
      && /^\d+$/.test(parts[4])) {
      pids.push(Number(parts[4]));
    }
  }
  return [...new Set(pids)];
}

// 查询失败返回 null：调用方必须按“查不清占用”拒派，绝不当成端口空闲。
export function listenersOn(port = PORT) {
  if (process.platform !== 'win32') {
    // Get-NetTCPConnection 只存在于 Windows；非 Windows 上无法核对命令行归属，
    // 一律按“查不清占用”处理，宁可停下也不误杀别的进程。
    return null;
  }
  try {
    const out = ps(
      `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue |` +
      ` Select-Object -ExpandProperty OwningProcess; exit 0`
    );
    return [...new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map(Number))];
  } catch {
    // 受限环境里 Get-NetTCPConnection 会“拒绝访问”；execFileSync 直接抛错。
    return netstatListeners(port);
  }
}

export function commandLineOf(pid) {
  if (process.platform !== 'win32') return null;
  try {
    const out = ps(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine; exit 0`);
    return (out || '').trim();
  } catch {
    return null;
  }
}

/** 判定一行的归属：e2e 孤儿 / 本项目其他沙箱 / 非本项目。 */
export function classifyCommandLine(pid, cmd) {
  if (cmd === null || cmd === undefined) return { pid, kind: 'unknown', cmd: '' };
  if (!cmd) return { pid, kind: 'unknown', cmd: '' };
  const isServer = SERVER_SCRIPT.test(cmd);
  if (isServer && E2E_DATA_DIR.test(cmd)) return { pid, kind: 'e2e', cmd };
  if (isServer) return { pid, kind: 'other-sandbox', cmd };
  return { pid, kind: 'not-ours', cmd };
}

export function classify(pid) {
  return classifyCommandLine(pid, commandLineOf(pid));
}

function killTree(pid) {
  execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
}

export function ensurePortFree({ dryRun = false, port = PORT } = {}) {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      killed: [],
      e2ePids: [],
      blocked: [{ pid: 0, kind: 'unknown', cmd: '' }],
      detail: '  非 Windows 平台无法读取端口归属，拒绝继续。',
    };
  }
  const pids = listenersOn(port);
  if (pids === null) {
    return {
      ok: false,
      killed: [],
      e2ePids: [],
      blocked: [{ pid: 0, kind: 'unknown', cmd: '' }],
      detail: `  端口 ${port} 占用查询失败（Get-NetTCPConnection 与 netstat 都不可用），按拒派处理。`,
    };
  }
  if (pids.length === 0) return { ok: true, killed: [], blocked: [] };

  const verdicts = pids.map(classify);
  const e2ePids = verdicts.filter((v) => v.kind === 'e2e').map((v) => v.pid);
  const blocked = verdicts.filter((v) => v.kind !== 'e2e');

  for (const v of e2ePids) {
    if (dryRun) continue;
    try { killTree(v); } catch { /* 已经自己退了 */ }
  }

  if (blocked.length > 0) {
    const detail = blocked
      .map((v) => v.cmd
        ? `  PID ${v.pid} [${v.kind}] ${v.cmd.slice(0, 120)}`
        : `  PID ${v.pid || '未知'} [${v.kind}] 进程归属无法确认，按拒派处理`)
      .join('\n');
    return { ok: false, killed: dryRun ? [] : e2ePids, e2ePids, blocked, detail };
  }
  return { ok: true, killed: dryRun ? [] : e2ePids, e2ePids, blocked: [] };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]); }
  catch { return false; }
})();
if (isMain) {
  const dryRun = process.argv.includes('--dry-run');
  const r = ensurePortFree({ dryRun });
  if (!r.ok) {
    console.error(`[e2e-port-guard] 端口 ${PORT} 被非 e2e 实例占用，拒绝继续：`);
    console.error(r.detail);
    console.error('[e2e-port-guard] 端口固定不换（换端口会换掉浏览器 origin）；请人工处理后再跑。');
    process.exit(1);
  }
  console.log(
    r.e2ePids && r.e2ePids.length
      ? `[e2e-port-guard] ${dryRun ? '将回收' : '已回收'}本项目 e2e 孤儿进程：${r.e2ePids.join(', ')}`
      : `[e2e-port-guard] 端口 ${PORT} 空闲`
  );
}
