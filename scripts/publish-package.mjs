#!/usr/bin/env node
// 发布打包器（G-11 / D24）：按白名单出 Git 归档，再逐层核对拒绝清单与隐私关键词。
// 白名单与拒绝清单是发布口径的唯一来源；改名单等于改发布面，须先经调度裁决。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT_DIR = path.join(ROOT, '.sandbox', 'release');
const PACKAGE_NAME = 'mybookshelf.zip';
const MANIFEST_NAME = 'mybookshelf.manifest.txt';
const TEMP_INDEX = path.join(OUT_DIR, '.publish.index');
const TEMP_OBJECTS = path.join(OUT_DIR, '.publish-objects');

// 白名单：只收这些顶层项，目录递归，单文件原样。顺序无关，匹配靠 isAllowed。
const ALLOWED = [
  '.gitignore',
  'LICENSE',
  'README.md',
  'package.json',
  'playwright.config.mjs',
  'src/',
  'scripts/',
  'tests/',
  'contract/'
];

// 拒绝清单：内部治理件与开发文档，永不入包；目录以 / 结尾。
// scripts/ 自 12-09 拍板起整体入包，自动化脚本按排除清单单独摘除。
const DENIED = [
  'handoff/',
  'docs/',
  '.workbuddy/',
  '.qoder/',
  '.sandbox/',
  'design-system/',
  'AGENTS.md',
  'DECISIONS.md',
  'watch_handoff.py',
  'handoff.config.json'
];

// 排除清单：随包目录内按文件摘除的条目（精确路径）。与拒绝清单同为发布口径唯一来源。
const EXCLUDED = [
  'scripts/dispatch-watchdog.ps1',
  'scripts/dispatch-watchdog-hidden.vbs',
  'scripts/README-dispatch-watchdog.md',
  'tests/contract/test_dispatch_watchdog.ps1',
  'tests/contract/test_watch_handoff.py'
];

// 隐私红线只认三类东西：真实用户主目录、真实书库/金库路径、密钥与账本数据。
// 不把 `ledger` / `handoff` 这类模块名或目录名当关键词——源码里本来就有 ledger.js。
const PRIVACY_TEXT = [
  { label: 'Windows 用户主目录', re: /C:[\\/]+Users[\\/]+(?!\.\.\.)[A-Za-z0-9._-]+/i },
  { label: '真实书库宿主路径', re: /C:[\\/]+Users[\\/]+(?!\.{3})[^\\/\s]+[\\/]+OneDrive[\\/]+Book\b/i },
  { label: '真实金库宿主路径', re: /C:[\\/]+Users[\\/]+(?!\.{3})[^\\/\s]+[\\/]+OneDrive[\\/]+my-reading-data\b/i },
  { label: '疑似私钥', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: '疑似云密钥', re: /\b(?:sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/ }
];

const PRIVACY_PATH = [
  { label: '账本数据文件', re: /(?:^|\/)ledger(?:[-_][^/]*)?\.json$/i },
  { label: '账本数据文件', re: /[^/]*账本[^/]*\.json$/i },
  { label: '环境变量文件', re: /(?:^|\/)\.env(?:\.[^/]+)?$/i },
  { label: '密钥文件', re: /\.(?:key|pem|pfx|p12)$/i },
  { label: '快照缓存', re: /(?:books-index|scan-cache)[^/]*\.json$/i }
];

const TEXT_EXT = new Set([
  '.md', '.json', '.js', '.mjs', '.cjs', '.css', '.html', '.svg', '.txt',
  '.yml', '.yaml', '.toml', '.gitignore', '.gitattributes', '.webmanifest',
  '.ps1', '.vbs', '.py'
]);

function fail(message) {
  console.error(`[发布打包] ${message}`);
  process.exit(1);
}

function runGit(args, options = {}) {
  const env = options.useRepoIndex ? process.env : {
    ...process.env,
    GIT_INDEX_FILE: TEMP_INDEX,
    // 归档树只用临时对象库：真实仓库对象库可能在只读沙箱里不可写，
    // 而 update-index 必须落 blob。alternates 让已有对象照常可读，仓库本体零写入。
    GIT_OBJECT_DIRECTORY: TEMP_OBJECTS,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: repoObjectsDir()
  };
  return execFileSync('git', args, {
    cwd: ROOT,
    env,
    encoding: 'buffer',
    maxBuffer: 512 * 1024 * 1024,
    input: options.input
  });
}

let repoObjectsCache = null;
function repoObjectsDir() {
  if (repoObjectsCache) return repoObjectsCache;
  // --git-path 兼容 worktree / submodule（那里 `.git` 是文件而不是目录）。
  const printed = execFileSync('git', ['rev-parse', '--git-path', 'objects'], {
    cwd: ROOT,
    encoding: 'utf8'
  }).trim();
  repoObjectsCache = path.resolve(ROOT, printed);
  return repoObjectsCache;
}

function deniedEntry(entry) {
  return DENIED.find(rule => entry === rule || entry.startsWith(rule));
}

// 白名单是前缀式：`src/` 匹配目录内全部，单文件必须精确相等。
function isAllowed(entry) {
  return ALLOWED.find(rule => rule.endsWith('/') ? entry.startsWith(rule) : entry === rule);
}

function listWorktree() {
  // -c 会把「索引里已删除、工作树不存在」的旧路径读出来；用「未删除的已跟踪 + 未跟踪」取真实工作树。
  const tracked = runGit(['ls-files', '--cached', '-z'], { useRepoIndex: true }).toString('utf8').split('\0').filter(Boolean);
  const untracked = runGit(['ls-files', '--others', '--exclude-standard', '-z'], { useRepoIndex: true })
    .toString('utf8').split('\0').filter(Boolean);
  return tracked.filter(entry => fs.existsSync(path.join(ROOT, entry))).concat(untracked);
}

function readWorktree(entry) {
  return fs.readFileSync(path.join(ROOT, entry));
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isText(entry) {
  return TEXT_EXT.has(path.extname(entry).toLowerCase()) || path.basename(entry).startsWith('.');
}

function privacyHits(entry, buffer) {
  const hits = [];
  const lowerEntry = entry.replace(/\\/g, '/').toLowerCase();
  for (const rule of PRIVACY_PATH) if (rule.re.test(lowerEntry)) hits.push(`${rule.label}: 路径`);
  if (!isText(entry)) return hits;
  const text = buffer.toString('utf8');
  for (const rule of PRIVACY_TEXT) if (rule.re.test(text)) hits.push(`${rule.label}: 内容`);
  return hits;
}

function backupExisting(file) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rolled = `${file}.${stamp}`;
  fs.renameSync(file, rolled);
  return path.basename(rolled);
}

function writeArchive(files) {
  if (fs.existsSync(TEMP_INDEX)) fs.rmSync(TEMP_INDEX, { force: true });
  if (fs.existsSync(TEMP_OBJECTS)) fs.rmSync(TEMP_OBJECTS, { recursive: true, force: true });
  fs.mkdirSync(TEMP_OBJECTS, { recursive: true });
  // 空索引起步：归档树只由白名单文件构成，不做「HEAD 全量减拒绝清单」，
  // 否则既不在白名单也不在拒绝清单的已跟踪文件（package-lock.json / .gitattributes）会混进发布物。
  runGit(['read-tree', '--empty']);
  runGit(['update-index', '--add', '--', ...files]);
  const tree = runGit(['write-tree']).toString('utf8').trim();
  if (!/^[0-9a-f]{40,64}$/.test(tree)) fail(`git write-tree 返回非法对象名：${tree}`);

  const packed = runGit(['ls-tree', '-r', '-z', '--name-only', tree]).toString('utf8').split('\0').filter(Boolean);
  const expected = files.slice().sort();
  const actual = packed.slice().sort();
  if (actual.length !== expected.length || actual.some((entry, index) => entry !== expected[index])) {
    const leaked = actual.filter(entry => !expected.includes(entry));
    fail(`归档树与白名单不一致，多出：${leaked.join('、') || '（缺失条目）'}`);
  }

  // -o 是相对 git 仓库根的路径，必须写绝对路径，否则压缩包会落在项目根而不是 .sandbox/release/。
  const archive = runGit(['archive', '--format=zip', '--prefix=mybookshelf/', '-o', path.join(OUT_DIR, PACKAGE_NAME), tree]);
  if (archive.length > 0) fail(`git archive 有意外输出：${archive.toString('utf8').slice(0, 200)}`);
  fs.rmSync(TEMP_INDEX, { force: true });
  fs.rmSync(TEMP_OBJECTS, { recursive: true, force: true });
  return path.join(OUT_DIR, PACKAGE_NAME);
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const worktree = listWorktree();
  const denied = [];
  const excluded = [];
  const allowed = [];
  const hits = [];
  const manifest = [];

  for (const entry of worktree) {
    const denyRule = deniedEntry(entry);
    if (denyRule) {
      denied.push({ entry, rule: denyRule });
      continue;
    }
    if (EXCLUDED.includes(entry)) {
      excluded.push(entry);
      continue;
    }
    const allowRule = isAllowed(entry);
    if (!allowRule) continue;
    const buffer = readWorktree(entry);
    const entryHits = privacyHits(entry, buffer);
    if (entryHits.length) hits.push({ entry, hits: entryHits });
    allowed.push(entry);
    manifest.push({ entry, bytes: buffer.length, sha256: sha256(buffer) });
  }

  if (hits.length) {
    const blocked = path.join(OUT_DIR, 'privacy-blockers.txt');
    fs.writeFileSync(blocked, hits.map(item => `${item.entry}\t${item.hits.join('；')}`).join('\n') + '\n', 'utf8');
    console.error('[发布打包] 隐私关键词命中，发布物不得生成：');
    for (const item of hits) console.error(`  - ${item.entry}：${item.hits.join('；')}`);
    console.error(`[发布打包] 阻塞清单：${path.relative(ROOT, blocked)}`);
    process.exit(1);
  }

  const archivePath = path.join(OUT_DIR, PACKAGE_NAME);
  const manifestPath = path.join(OUT_DIR, MANIFEST_NAME);
  const blockedPath = path.join(OUT_DIR, 'privacy-blockers.txt');
  if (fs.existsSync(blockedPath)) fs.rmSync(blockedPath, { force: true });
  const rolledArchive = backupExisting(archivePath);
  const rolledManifest = backupExisting(manifestPath);
  writeArchive(allowed);

  const header = [
    '# My-BookShelf 发布清单',
    `# 生成时间：${new Date().toISOString()}`,
    `# 源提交：${runGit(['rev-parse', 'HEAD'], { useRepoIndex: true }).toString('utf8').trim()}（含未提交工作树改动）`,
    `# 文件数：${manifest.length}`,
    '# 格式：<字节数>\t<sha256>\t<路径>',
    ''
  ].join('\n');
  const body = manifest.map(item => `${item.bytes}\t${item.sha256}\t${item.entry}`).join('\n');
  fs.writeFileSync(manifestPath, `${header}${body}\n`, 'utf8');

  const totals = manifest.reduce((sum, item) => sum + item.bytes, 0);
  console.log(`[发布打包] 输出目录：${path.relative(ROOT, OUT_DIR)}`);
  console.log(`[发布打包] 归档：${PACKAGE_NAME}（${fs.statSync(archivePath).size} 字节，${manifest.length} 文件）`);
  console.log(`[发布打包] 清单：${MANIFEST_NAME}（未压缩合计 ${totals} 字节）`);
  if (rolledArchive) console.log(`[发布打包] 旧归档已滚动为：${rolledArchive}`);
  if (rolledManifest) console.log(`[发布打包] 旧清单已滚动为：${rolledManifest}`);
  console.log(`[发布打包] 拒绝清单：排除 ${denied.length} 项，入包 0 项`);
  if (excluded.length) console.log(`[发布打包] 排除清单：随包目录内摘除 ${excluded.length} 项：${excluded.join('、')}`);
  console.log('[发布打包] 隐私扫描：0 命中（用户主目录 / 真实库路径 / 密钥 / 账本数据）');
  console.log('');
  for (const item of manifest) console.log(`${String(item.bytes).padStart(9)}\t${item.entry}`);
}

main();
