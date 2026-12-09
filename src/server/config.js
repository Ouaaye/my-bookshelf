'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const APPDATA = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
// 默认根目录运行时拼装（D60）：源码不留真实主目录，Windows 用 USERPROFILE，取不到再回落 homedir()。
const USER_HOME = process.env.USERPROFILE || os.homedir();
const CONFIG_DIR = path.join(APPDATA, 'MyBookShelf');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
const LEDGER_DIR = path.join(CONFIG_DIR, 'ledger');
const CACHE_DIR = path.join(CONFIG_DIR, 'cache');
const JOBS_DIR = path.join(CONFIG_DIR, 'jobs');

const DEFAULT_SCAN_EXTENSIONS = ['.epub', '.pdf', '.mobi', '.azw3', '.fb2', '.md', '.txt', '.docx', '.rtf', '.html'];

const DEFAULTS = {
  BOOK_DIR: path.join(USER_HOME, 'OneDrive', 'Book'),
  readerDataDirectory: path.join(USER_HOME, 'OneDrive', 'my-reading-data'),
  readingPartnerDir: '',
  readerBaseUrl: 'http://127.0.0.1:5500/',
  port: 8752, // 契约 const，不换端口
  role: 'primary',
  deviceId: '',
  cacheLimit: 209715200,
  snapshotDir: '',
  scanIntervalMinutes: 30,
  scanExtensions: DEFAULT_SCAN_EXTENSIONS,
  cloudApiKey: ''
};

function normalizeScanExtensions(value, warn) {
  if (!Array.isArray(value) || value.length === 0
    || value.some(ext => typeof ext !== 'string' || !/^\.[a-z0-9]{1,10}$/.test(ext))) {
    if (warn) console.warn('[config] scanExtensions 非法，回落默认白名单');
    return DEFAULT_SCAN_EXTENSIONS.slice();
  }
  if (new Set(value).size !== value.length) {
    if (warn) console.warn('[config] scanExtensions 含重复项，回落默认白名单');
    return DEFAULT_SCAN_EXTENSIONS.slice();
  }
  return value.slice();
}

// 阅读状态四档做成数据（contract\vocabulary.md：可增删改名改色，不是枚举常量）。
// id 是契约值（账本里存这个），name 是文案。
const DEFAULT_STATUSES = [
  { id: 'want', name: '想读', color: '#4F46E5' },
  { id: 'reading', name: '在读', color: '#EA580C' },
  { id: 'read', name: '读过', color: '#0F6E56' },
  { id: 'reread', name: '值得重读', color: '#7C3AED' }
];

// 只从进程参数覆盖根目录，禁止硬编码真库到业务代码
// --root / --reader-root 是沙箱覆盖；--data-dir 把账本/审计/job 也搬进沙箱，
// 防止测试写脏真账本（%APPDATA%\MyBookShelf）。三个都不写回 config.json。
function parseOverrides(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) out.BOOK_DIR = path.resolve(argv[++i]);
    if (argv[i] === '--reader-root' && argv[i + 1]) out.readerDataDirectory = path.resolve(argv[++i]);
    if (argv[i] === '--partner-root' && argv[i + 1]) out.readingPartnerDir = path.resolve(argv[++i]);
    if (argv[i] === '--data-dir' && argv[i + 1]) out._dataDir = path.resolve(argv[++i]);
    if (argv[i] === '--config' && argv[i + 1]) out._configPath = path.resolve(argv[++i]);
  }
  return out;
}

function loadConfig(argv) {
  const overrides = parseOverrides(argv || process.argv.slice(2));
  const DATA_DIR = overrides._dataDir || CONFIG_DIR;
  const cfgPath = overrides._configPath || path.join(DATA_DIR, 'config.json');
  let fromFile = {};
  try {
    if (fs.existsSync(cfgPath)) fromFile = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (e) {
    throw new Error(`config.json 解析失败: ${cfgPath}: ${e.message}`);
  }
  const cfg = Object.assign({}, DEFAULTS, fromFile, overrides);
  delete cfg._configPath;
  delete cfg._dataDir;
  if (!cfg.deviceId) cfg.deviceId = crypto.randomBytes(8).toString('hex');
  cfg.port = 8752; // 契约写死，配置文件改不动
  cfg.scanExtensions = normalizeScanExtensions(cfg.scanExtensions, true);
  if (!Array.isArray(cfg.statuses) || !cfg.statuses.length) cfg.statuses = DEFAULT_STATUSES.slice();
  cfg.paths = {
    CONFIG_DIR: DATA_DIR,
    CONFIG_PATH: cfgPath,
    LEDGER_DIR: path.join(DATA_DIR, 'ledger'),
    CACHE_DIR: path.join(DATA_DIR, 'cache'),
    JOBS_DIR: path.join(DATA_DIR, 'jobs')
  };
  if (!cfg.snapshotDir) cfg.snapshotDir = path.join(DATA_DIR, 'ledger-snapshot');
  cfg.readOnly = cfg.role === 'secondary';
  return cfg;
}

function saveConfig(cfg) {
  const dir = cfg.paths ? cfg.paths.CONFIG_DIR : CONFIG_DIR;
  fs.mkdirSync(dir, { recursive: true });
  const clone = Object.assign({}, cfg);
  delete clone.paths;
  delete clone.readOnly;
  const target = cfg.paths ? cfg.paths.CONFIG_PATH : CONFIG_PATH;
  fs.writeFileSync(target, JSON.stringify(clone, null, 2), 'utf8');
}

// 用户在「首次绑定引导 / 设置」里选书库目录时的校验。
// 默认路径只是兜底；真正用的路径来自用户选择（config.json）或沙箱覆盖（--root，不写回）。
function validateBookDir(dir, otherDir) {
  const e = (hint) => { const x = new Error(hint); x.code = 'BAD_REQUEST'; return x; };
  let abs;
  try { abs = path.resolve(dir); } catch (_) { throw e('BOOK_DIR 路径无效'); }
  if (!fs.existsSync(abs)) throw e('BOOK_DIR 不存在: ' + abs);
  if (!fs.statSync(abs).isDirectory()) throw e('BOOK_DIR 不是目录: ' + abs);
  const parsed = path.parse(abs);
  if (!parsed.root || abs === parsed.root) throw e('不能把盘符根目录当书库');
  if (abs === path.dirname(abs)) throw e('路径无效');
  if (otherDir) {
    const other = path.resolve(otherDir);
    if (abs === other || abs.startsWith(other + path.sep) || other.startsWith(abs + path.sep)) {
      throw e('书库目录不能与阅读器数据目录重叠');
    }
  }
  try { fs.readdirSync(abs); } catch (err) { throw e('BOOK_DIR 无法枚举: ' + err.message); }
  return abs;
}

function pathsOverlap(firstDir, secondDir) {
  if (!firstDir || !secondDir) return false;
  const first = path.resolve(firstDir).toLowerCase();
  const second = path.resolve(secondDir).toLowerCase();
  return first === second || first.startsWith(second + path.sep) || second.startsWith(first + path.sep);
}

function validatePartnerDir(dir, bookDir, readerDir) {
  const e = (hint) => { const x = new Error(hint); x.code = 'BAD_REQUEST'; return x; };
  if (typeof dir !== 'string' || !dir.trim()) throw e('readingPartnerDir 不能为空');
  let abs;
  try { abs = path.resolve(dir); } catch (_) { throw e('readingPartnerDir 路径无效'); }
  if (!fs.existsSync(abs)) throw e('readingPartnerDir 不存在: ' + abs);
  if (!fs.statSync(abs).isDirectory()) throw e('readingPartnerDir 不是目录: ' + abs);
  const parsed = path.parse(abs);
  if (!parsed.root || abs === parsed.root) throw e('不能把盘符根目录当阅读伙伴产出目录');
  if (abs === path.dirname(abs)) throw e('readingPartnerDir 路径无效');
  if (pathsOverlap(abs, bookDir)) throw e('阅读伙伴产出目录不能与书库目录重叠');
  if (pathsOverlap(abs, readerDir)) throw e('阅读伙伴产出目录不能与阅读器数据目录重叠');
  try { fs.readdirSync(abs); } catch (err) { throw e('readingPartnerDir 无法枚举: ' + err.message); }
  return abs;
}

// 运行时 token：启动生成，只写本地，不进 git、不进账本
function issueRuntimeToken(dataDir) {
  const dir = dataDir || CONFIG_DIR;
  fs.mkdirSync(dir, { recursive: true });
  const token = crypto.randomBytes(32).toString('hex');
  const p = path.join(dir, 'runtime-token');
  fs.writeFileSync(p, token, { encoding: 'utf8', mode: 0o600 });
  return token;
}

module.exports = { loadConfig, saveConfig, validateBookDir, validatePartnerDir, issueRuntimeToken, normalizeScanExtensions, DEFAULTS, DEFAULT_SCAN_EXTENSIONS, DEFAULT_STATUSES, CONFIG_DIR, CONFIG_PATH, LEDGER_DIR, CACHE_DIR, JOBS_DIR };
