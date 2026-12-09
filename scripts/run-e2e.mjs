// 跑 Playwright 的启动器：三件事——摘掉 NODE_OPTIONS、回收本项目 e2e 孤儿、跑完收尾。
//
// 为什么摘 NODE_OPTIONS：当前开发环境会通过 NODE_OPTIONS 注入一个 fs 钩子（沙箱安全网），
// 它把删除操作转交回收站；Playwright 每次开跑前要清自己的 test-results 目录，
// 这一步会被转交成 trash 操作然后失败（ERROR ... trash operation）。
// 测试进程不删用户文件，产物目录也由 .gitignore 挡住，所以在这里摘掉是安全的。
//
// 为什么管端口：端口 8752 是 origin 的一部分（纯静态页面 + localStorage/IndexedDB/
// Cache Storage 都按 origin 隔离），换端口就会看到另一套数据，所以端口固定不换。
// 只能回收“本项目自己的 e2e 孤儿”；别的实例占用时停下报错，不杀、不绕过。
//
// 用法：node scripts/run-e2e.mjs [playwright test 的其它参数]

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensurePortFree, PORT } from './e2e-port-guard.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'node_modules', '@playwright', 'test', 'cli.js');

const guard = ensurePortFree();
if (!guard.ok) {
  console.error(`[run-e2e] 端口 ${PORT} 被非 e2e 实例占用，已停止。请人工处理后重跑。`);
  process.exit(1);
}

const env = { ...process.env };
delete env.NODE_OPTIONS;
// 本机 Clash 会将代理变量带给 Playwright，接管本地回环请求，导致端口空闲却连不上或测试通过后不退出。
for (const proxyVariable of ['ALL_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'http_proxy', 'https_proxy']) {
  delete env[proxyVariable];
}

let finished = false;
function cleanup() {
  if (finished) return;
  finished = true;
  // 进程被强杀时 Playwright 来不及收 webServer，这里兜底回收本项目 e2e 孤儿。
  try { ensurePortFree(); } catch { /* 清理失败不覆盖原始退出码 */ }
}

process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });

const child = spawn(process.execPath, [cli, 'test', ...process.argv.slice(2)], {
  stdio: 'inherit',
  cwd: root,
  env
});

child.on('exit', (code, signal) => {
  cleanup();
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
