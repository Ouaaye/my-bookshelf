// 源码白名单测试：readerVault.js 只允许出现读 API，出现写 API 就红。
// 机制兜底，不靠自觉。跑法：node tests/contract/readerVault-whitebox.mjs
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.join(here, '..', '..', 'src', 'server', 'readerVault.js');
const src = fs.readFileSync(srcPath, 'utf8');
const commentsStripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

// 禁止的写 API（含 fs.promises 形式与 fs 直接调用）
const WRITE_APIS = [
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync',
  'unlink', 'unlinkSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync',
  'rename', 'renameSync', 'mkdir', 'mkdirSync', 'truncate', 'truncateSync',
  'createWriteStream', 'copyFile', 'copyFileSync', 'chmod', 'chmodSync',
  'openSync', 'open' // 金库只读也不需要 open：所有读都走 readFileSync/readdir/stat
];
const found = [];
for (const api of WRITE_APIS) {
  const re = new RegExp('\\bf(?:s)?\\s*\\.\\s*' + api + '\\s*\\(');
  if (re.test(commentsStripped)) found.push('fs.' + api + '()');
  const reP = new RegExp('\\bfsp\\s*\\.\\s*' + api + '\\s*\\(');
  if (reP.test(commentsStripped)) found.push('fsp.' + api + '()');
}

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

check('readerVault 源码不含任何写 API', found.length === 0);
if (found.length) console.log('  命中: ' + found.join(', '));

// 运行期验证：指向沙箱金库，只读拿到三本书，笔记自己数 = 2
const root = path.join(here, '..', 'fixtures', 'reader');
const rv = await import(pathToFileURL(srcPath).href);
const st = rv.validate(root);
check('绑定校验 available=true', st.available === true);
check('书数=3（枚举 books/*.json，不信索引）', st.bookCount === 3);
const books = rv.listBooks(root);
check('rb-003 即使 shelf-index 漏掉也能看到', books.some(b => b.bookId === 'rb-003'));
check('rb-003 标数据未备份（indexMissing）', books.find(b => b.bookId === 'rb-003')?.integrity?.display === '数据未备份');
const rb1 = books.find(b => b.bookId === 'rb-001');
check('rb-001 笔记自己数=2（不信 noteCount=99）', rb1?.noteCount === 2);
check('rb-001 已删笔记被过滤', rb1?.notes?.length === 2 && !rb1.notes.some(n => n.noteId === 'n-001-3'));
check('rb-001 镜像可用', rb1?.mirror?.available === true);
check('rb-002 无镜像标未备份', books.find(b => b.bookId === 'rb-002')?.integrity?.mirrorMissing === true);

// R010：跑真实签票据 / 执行前复验 / 审计落盘，只替换回收站子进程。
// stub 主动报错，既不启动 PowerShell，也不删 fixture 或写 tombstone。
const opsPath = path.join(here, '..', '..', 'src', 'server', 'fileOps.js');
const opsRequire = createRequire(opsPath);
const opsModule = { exports: {} };
let recycleCalls = 0;
const loadOps = vm.runInNewContext(
  '(function(require, module) {\n' + fs.readFileSync(opsPath, 'utf8') + '\n})',
  { process: { platform: 'win32' } }, { filename: opsPath }
);
loadOps(name => name === 'child_process' ? {
  execFile(_command, _args, _options, callback) {
    recycleCalls++;
    callback(new Error('R010 stub: refuse recycling'), '', '');
  }
} : opsRequire(name), opsModule);
const ops = opsModule.exports;
const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mybookshelf-r010-'));
let auditTicket;
try {
  const cfg = { BOOK_DIR: path.join(here, '..', 'fixtures', 'book'), paths: { CONFIG_DIR: auditDir } };
  const originalPath = '02-技术/深空信标 - 陆星河.epub';
  const book = { id: 'r010-audit-book', path: originalPath, bytesLocal: true, hashState: 'unverified' };
  auditTicket = ops.issueTicket(cfg, ops.preview(cfg, [book.id], [book], 'R010 whitebox'));
  const originalTargets = JSON.stringify(auditTicket.targets);
  const result = await ops.execute(cfg, auditTicket.ticketId, [book], 'r010-audit-request');
  const records = ops.readAudit(cfg).filter(r => ['ticket-issued', 'recheck'].includes(r.stage));
  check('ticket-issued / recheck 审计均保留原 path 并补 pathBefore，执行票据不变',
    records.length === 2 && records[0].stage === 'ticket-issued' && records[1].stage === 'recheck'
    && records.every(r => r.targets.length === 1
      && r.targets[0].id === book.id && r.targets[0].pathBefore === originalPath && r.targets[0].path === originalPath)
    && JSON.stringify(ops.loadTicket(cfg, auditTicket.ticketId).targets) === originalTargets
    && !Object.hasOwn(auditTicket.targets[0], 'pathBefore')
    && recycleCalls === 1 && result.items[0]?.result === 'failed'
    && fs.existsSync(path.join(cfg.BOOK_DIR, originalPath)));
  const ticketAudit = ops.readAudit(cfg).filter(r => ['ticket-issued', 'recheck', 'failed'].includes(r.stage));
  check('同一票据 ticket-issued / recheck / failed 审计 ticketId 一致',
    ticketAudit.length === 3 && ticketAudit.every(r => r.ticketId === auditTicket.ticketId),
    ticketAudit.map(r => [r.stage, r.ticketId]));
} finally {
  // 只清理由本用例创建的临时审计文件，不递归、不清理工作树。
  const ticketFile = auditTicket && path.join(auditDir, 'tickets', auditTicket.ticketId + '.json');
  for (const file of [ticketFile, path.join(auditDir, 'audit.ndjson')]) {
    if (file && fs.existsSync(file)) fs.unlinkSync(file);
  }
  if (fs.existsSync(path.join(auditDir, 'tickets'))) fs.rmdirSync(path.join(auditDir, 'tickets'));
  fs.rmdirSync(auditDir);
}

// R021：预检拒绝（HASH_CHANGED）必须留 rejected 审计，且不进回收站、不改 fixture。
const rejectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mybookshelf-r021-'));
let rejectTicket;
try {
  const cfg = { BOOK_DIR: path.join(here, '..', 'fixtures', 'book'), paths: { CONFIG_DIR: rejectDir } };
  const targetPath = '02-技术/深空信标 - 陆星河.epub';
  const tampered = { id: 'r021-reject-book', path: targetPath, bytesLocal: true, hashState: 'unverified', contentHash: '0'.repeat(64) };
  rejectTicket = ops.issueTicket(cfg, ops.preview(cfg, [tampered.id], [tampered], 'R021 whitebox'));
  const recycleBefore = recycleCalls;
  let thrown = null;
  try { await ops.execute(cfg, rejectTicket.ticketId, [tampered], 'r021-reject-request'); }
  catch (e) { thrown = e; }
  const rejected = ops.readAudit(cfg).filter(r => r.result === 'rejected');
  check('篡改 contentHash → execute 抛 HASH_CHANGED', thrown?.code === 'HASH_CHANGED');
  check('预检拒绝留唯一 rejected 审计（stage=recheck，带 ticketId/目标/错误码）',
    rejected.length === 1 && rejected[0].kind === 'delete' && rejected[0].stage === 'recheck'
    && rejected[0].ticketId === rejectTicket.ticketId
    && rejected[0].targets.length === 1 && rejected[0].targets[0].id === tampered.id
    && rejected[0].targets[0].pathBefore === targetPath && rejected[0].targets[0].errorCode === 'HASH_CHANGED'
    && typeof rejected[0].detail === 'string' && rejected[0].detail.length > 0);
  check('拒绝路径不进回收站（stub 调用数不增加）', recycleCalls === recycleBefore);
  check('拒绝路径票据未写回（无 replay）', !Object.hasOwn(ops.loadTicket(cfg, rejectTicket.ticketId), 'clientRequestId'));
  check('拒绝路径 fixture 文件仍在', fs.existsSync(path.join(cfg.BOOK_DIR, targetPath)));
} finally {
  // 同样只清本用例创建的临时文件，不动工作树。
  const ticketFile = rejectTicket && path.join(rejectDir, 'tickets', rejectTicket.ticketId + '.json');
  for (const file of [ticketFile, path.join(rejectDir, 'audit.ndjson')]) {
    if (file && fs.existsSync(file)) fs.unlinkSync(file);
  }
  if (fs.existsSync(path.join(rejectDir, 'tickets'))) fs.rmdirSync(path.join(rejectDir, 'tickets'));
  fs.rmdirSync(rejectDir);
}

// R022：票据在签票时绑定 contentHash；recheck 优先用票据 hash，无 hash 才回退当前账本。
// 仍用回收站 stub，只调 recheck / issueTicket，不实际删除 fixture。
const bindDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mybookshelf-r022-'));
try {
  const cfg = { BOOK_DIR: path.join(here, '..', 'fixtures', 'book'), paths: { CONFIG_DIR: bindDir } };
  const bookPath = '02-技术/深空信标 - 陆星河.epub';
  const realHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(cfg.BOOK_DIR, bookPath))).digest('hex');
  const signedBook = { id: 'r022-bind-book', path: bookPath, bytesLocal: true, hashState: 'verified', contentHash: realHash };

  // 1) 正确绑定：签票时书单的 contentHash 必须写进票据 hash，与真实文件一致。
  const bindTicket = ops.issueTicket(cfg, ops.preview(cfg, [signedBook.id], [signedBook], 'R022 bind'), [signedBook]);
  check('签票把签票时 contentHash 写入票据 hash', bindTicket.targets[0]?.hash === realHash);

  // 2) 签票后账本 hash 变化：recheck 仍以票据 hash 为准，不误判。
  const drifted = { ...signedBook, contentHash: 'f'.repeat(64) };
  let driftErr = null;
  try { await ops.recheck(cfg, bindTicket, [drifted]); } catch (e) { driftErr = e; }
  check('签票后账本 hash 变化：recheck 用票据 hash，不误判',
    driftErr === null && bindTicket.targets[0]?.hash === realHash);

  // 3) 错误绑定拒绝：签票时 hash 错、当前账本 hash 正确，仍按票据 hash 抛 HASH_CHANGED（票据优先）。
  const wrongHash = '0'.repeat(64);
  const wrongBook = { ...signedBook, id: 'r022-wrong-book', contentHash: wrongHash };
  const wrongTicket = ops.issueTicket(cfg, ops.preview(cfg, [wrongBook.id], [wrongBook], 'R022 wrong'), [wrongBook]);
  let wrongErr = null;
  try { await ops.recheck(cfg, wrongTicket, [{ ...wrongBook, contentHash: realHash }]); } catch (e) { wrongErr = e; }
  check('错误绑定 hash 拒绝且票据优先（保留 expected/actual）',
    wrongErr?.code === 'HASH_CHANGED' && wrongErr.detail?.expected === wrongHash && wrongErr.detail?.actual === realHash);

  // 4) 无 hash 回退：签票时书单无 contentHash（票据 hash=null），recheck 回退当前账本 hash。
  const noHashBook = { id: 'r022-fallback-book', path: bookPath, bytesLocal: true, hashState: 'unverified' };
  const fallbackTicket = ops.issueTicket(cfg, ops.preview(cfg, [noHashBook.id], [noHashBook], 'R022 fallback'), [noHashBook]);
  let fallbackErr = null;
  try { await ops.recheck(cfg, fallbackTicket, [{ ...noHashBook, contentHash: realHash }]); } catch (e) { fallbackErr = e; }
  check('票据无 hash 时回退当前账本 hash（一致则通过）',
    fallbackTicket.targets[0]?.hash === null && fallbackErr === null);
} finally {
  // 只清本用例在临时目录创建的文件，不触碰 fixture 或工作树。
  const ticketDir = path.join(bindDir, 'tickets');
  if (fs.existsSync(ticketDir)) {
    for (const name of fs.readdirSync(ticketDir)) fs.unlinkSync(path.join(ticketDir, name));
    fs.rmdirSync(ticketDir);
  }
  const auditFile = path.join(bindDir, 'audit.ndjson');
  if (fs.existsSync(auditFile)) fs.unlinkSync(auditFile);
  fs.rmdirSync(bindDir);
}

// R047（D42）：scanner 只收 scanExtensions 白名单内扩展名，白名单外不入库。
// 白盒绑 scanner 模块的公开行为（scan / formatByExt），不碰私有实现或内部组织。
{
  const scanner = createRequire(import.meta.url)(path.join(here, '..', '..', 'src', 'server', 'scanner.js'));
  const DEFAULT_SCAN_EXTENSIONS = ['.epub', '.pdf', '.mobi', '.azw3', '.fb2', '.md', '.txt', '.docx', '.rtf', '.html'];
  const scanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mybookshelf-r047-'));
  try {
    const sub = path.join(scanDir, '01-测试');
    fs.mkdirSync(sub, { recursive: true });
    for (const name of ['书.epub', '文.pdf', '笔.md', '档.docx', '脏.jpg', '装.exe', '表.xlsx', '缩.pdf.jpg', '无扩展']) {
      fs.writeFileSync(path.join(sub, name), 'r047 fixture bytes');
    }
    const scanDefault = await scanner.scan({ BOOK_DIR: scanDir, scanExtensions: DEFAULT_SCAN_EXTENSIONS });
    const baseName = (f) => String(f.path).split(/[\\/]/).pop();
    const namesDefault = scanDefault.files.map(baseName).sort();
    check('R047 默认白名单只收 epub/pdf/md/docx',
      JSON.stringify(namesDefault) === JSON.stringify(['书.epub', '文.pdf', '笔.md', '档.docx'].sort()), namesDefault);
    check('R047 白名单外样本（jpg/exe/xlsx/pdf.jpg/无扩展）不入库',
      !scanDefault.files.some(f => ['脏.jpg', '装.exe', '表.xlsx', '缩.pdf.jpg', '无扩展'].includes(baseName(f))),
      scanDefault.files.map(baseName));
    const expectedFormats = { '书.epub': 'epub', '文.pdf': 'pdf', '笔.md': 'md', '档.docx': 'docx' };
    check('R047 白名单内 format 按扩展名判定正确',
      scanDefault.files.every(f => expectedFormats[baseName(f)] === f.format),
      scanDefault.files.map(f => [baseName(f), f.format]));
    check('R047 扫描计数只算白名单内文件',
      Object.values(scanDefault.counts).reduce((a, n) => a + n, 0) === 4, scanDefault.counts);

    fs.writeFileSync(path.join(sub, '测.xyz'), 'r047 fixture bytes');
    const scanCustom = await scanner.scan({ BOOK_DIR: scanDir, scanExtensions: ['.jpg', '.xyz'] });
    const namesCustom = scanCustom.files.map(baseName).sort();
    check('R047 自定义白名单生效（只收 .jpg/.xyz）',
      JSON.stringify(namesCustom) === JSON.stringify(['脏.jpg', '缩.pdf.jpg', '测.xyz'].sort()), namesCustom);
    check('R047 自定义收编的扩展名 format 不再标 unknown',
      scanCustom.files.length === 3 && scanCustom.files.every(f => ['jpg', 'xyz'].includes(f.format)),
      scanCustom.files.map(f => [baseName(f), f.format]));
  } finally {
    fs.rmSync(scanDir, { recursive: true, force: true });
  }
}

// R052（D44）：parseFilename 剥离规则 + 括注作者保守抽取 + scanner/reconcile 存量回填。
// 白盒只绑 duplicate.parseFilename 与 scanner.scan / catalog.reconcile 公开行为，不碰私有实现。
{
  const reqLocal = createRequire(import.meta.url);
  const { parseFilename } = reqLocal(path.join(here, '..', '..', 'src', 'server', 'duplicate.js'));
  const scanner = reqLocal(path.join(here, '..', '..', 'src', 'server', 'scanner.js'));
  const catalog = reqLocal(path.join(here, '..', '..', 'src', 'server', 'catalog.js'));
  const ledger = reqLocal(path.join(here, '..', '..', 'src', 'server', 'ledger.js'));

  const cases = [
    ['裸 libgen.li 剥离', '示例书名甲 - libgen.li.epub', { title: '示例书名甲', author: null }],
    ['三域名括号剥离', '示例书名乙 (z-library.sk, 1lib.sk, z-lib.sk).epub', { title: '示例书名乙', author: null }],
    ['[英 阅读完] 仅剥状态词并保留国籍段', '[英 阅读完]艾伦 示例传记.epub', { title: '艾伦 示例传记', author: '英' }],
    ['已读- 前缀剥离', '已读-示例手册 - 林青.epub', { title: '示例手册', author: '林青' }],
    ['在读-/想读- 前缀剥离', '想读-人类简史 (尤瓦尔·赫拉利).epub', { title: '人类简史', author: '尤瓦尔·赫拉利' }],
    ['多扩展名链剥离(.epub.jpg/.pdf.epub.png)', '算法导论.pdf.epub.png', { title: '算法导论', author: null }],
    ['年份来源括号(2018, xjdcn)剥离', '示例研报 (2018, xjdcn) (Z-Library).pdf', { title: '示例研报', author: null }],
    ['重复计数(1)与版本括号剥离', '示例札记 (1) (第2版) (纪念版) (pdf) (z-lib.org).epub', { title: '示例札记', author: null }],
    ['括注作者抽取(中英文+去著/编尾缀)', '示例通论 (陈明远 著) (Z-Library).epub', { title: '示例通论', author: '陈明远' }],
    ['括注英文作者抽取且不误伤姓氏 Tan', '交易与市场 (Larry Tan) (Z-Library).pdf', { title: '交易与市场', author: 'Larry Tan' }],
    ['含正文括号不被误吃为作者或噪声', '软件架构（含微服务实战案例：第3卷）.epub', { title: '软件架构（含微服务实战案例：第3卷）', author: null }],
    ['含年份与 NEW 括号不当作者', '世界史 (2020 NEW 典藏版).epub', { title: '世界史', author: null }],
    ['猜不到标题与作者时留 null', '(Z-Library).epub', { title: null, author: null }]
  ];
  for (const [label, input, expected] of cases) {
    const first = parseFilename(input);
    const second = parseFilename(input);
    check(`R052 ${label}`,
      first.title === expected.title && first.author === expected.author && first.titleSource === 'filename',
      { input, got: first, expected });
    check(`R052 幂等(${label})`,
      JSON.stringify(first) === JSON.stringify(second),
      { first, second });
  }

  // R063（D58）：双语副标题「中文标题 = English Title」保守剥离，只认首个半角 `=`。
  const bilingualCases = [
    ['左 CJK 右拉丁（右段尾括注不参与判定）', '示例星图 = Atlas of Example Stars (林间 著).epub', '示例星图'],
    ['`=` 前无空格', '示例星图= Atlas of Example Stars.epub', '示例星图'],
    ['右段含 CJK 不动', '示例星图 = 星图补遗.epub', '示例星图 = 星图补遗'],
    ['左段无 CJK（纯英文=纯英文）不动', 'Atlas = Star Chart.epub', 'Atlas = Star Chart'],
    ['多个 `=` 只按第一个切', '示例星图 = Atlas = More.epub', '示例星图'],
    ['不含 `=` 维持原行为', '示例星图 Atlas.epub', '示例星图 Atlas']
  ];
  for (const [label, input, expectedTitle] of bilingualCases) {
    const first = parseFilename(input);
    const second = parseFilename(input);
    check(`R063 ${label}`,
      first.title === expectedTitle && first.author === null && first.titleSource === 'filename',
      { input, got: first, expectedTitle });
    check(`R063 幂等(${label})`,
      JSON.stringify(first) === JSON.stringify(second),
      { first, second });
  }
  const guardedCjk = parseFilename('示例星图 = 星图补遗 (林间 著).epub');
  check('R063 右段正文含 CJK 时整串保留（尾括注只走作者抽取，不豁免判定）',
    guardedCjk.title === '示例星图 = 星图补遗' && guardedCjk.author === '林间',
    guardedCjk);
  const fullWidthEq = parseFilename('示例星图 ＝ Atlas of Example Stars.epub');
  check('R063 全角 ＝ 不触发剥离（规则面只认半角 =）',
    fullWidthEq.title === '示例星图 ＝ Atlas of Example Stars',
    fullWidthEq);
  const cjkParenNoRole = parseFilename('示例星图 = Atlas of Example Stars (星图补遗).epub');
  check('R063 右段尾部括注即使含 CJK 也不参与判定（只认括注外正文）',
    cjkParenNoRole.title === '示例星图' && cjkParenNoRole.author === null,
    cjkParenNoRole);

  // R065（D58 二段炮第一刀）：括注作者抽取三维度增强（分隔符字符集 / 译角色词 / 西文倒装与
  // 中英嵌套形状）。名字全部自造；每处放宽都配一条反例守卫，绑的是 parseFilename 公开行为。
  const r065Positives = [
    ['多人名全角逗号分隔', '示例诗章 (陆衡，顾清).epub', { title: '示例诗章', author: '陆衡，顾清' }],
    ['多人名顿号分隔', '示例别集 (陆衡、顾清).epub', { title: '示例别集', author: '陆衡，顾清' }],
    ['西文倒装（半角逗号）', '示例纪事 (Marchetti, Aldo).epub', { title: '示例纪事', author: 'Marchetti, Aldo' }],
    ['西文倒装（全角逗号归一）', '示例纪事 (Marchetti，Aldo).epub', { title: '示例纪事', author: 'Marchetti, Aldo' }],
    ['中文名（英文原名）单层嵌套', '示例图谱 (陆衡（Lu Heng）).epub', { title: '示例图谱', author: '陆衡' }],
    ['著；译角色词长串（含国别前缀）', '示例文集 ([法] 里昂·马雷 著；陆衡 译).epub', { title: '示例文集', author: '里昂·马雷，陆衡' }],
    ['国别前缀 + 著尾缀', '示例档案 ([英] 安雅·里德 著).epub', { title: '示例档案', author: '安雅·里德' }],
    ['译 / 翻译 尾缀剥离', '示例杂录 (沈砚 翻译).epub', { title: '示例杂录', author: '沈砚' }],
    ['单人名零回归', '示例史话 (陈望舒).epub', { title: '示例史话', author: '陈望舒' }]
  ];
  for (const [label, input, expected] of r065Positives) {
    const first = parseFilename(input);
    const second = parseFilename(input);
    check(`R065 ${label}`,
      first.title === expected.title && first.author === expected.author && first.titleSource === 'filename',
      { input, got: first, expected });
    check(`R065 幂等(${label})`,
      JSON.stringify(first) === JSON.stringify(second),
      { first, second });
  }

  const r065Negatives = [
    ['年份+版次括注不当作者', '示例年鉴 (2018年版).epub', { title: '示例年鉴', author: null }],
    ['z-lib 与典藏版括注不当作者', '示例汇编 (z-lib.org 典藏版).epub', { title: '示例汇编', author: null }],
    ['描述性子句（>32 字）不当作者',
      '示例札记 (关于城市记忆与日常生活的三十篇随笔以及若干附录与访谈记录合集).epub',
      { title: '示例札记 (关于城市记忆与日常生活的三十篇随笔以及若干附录与访谈记录合集)', author: null }],
    ['册数/插图本括注不当作者', '示例合集 (全三册，插图本).epub', { title: '示例合集 (全三册，插图本)', author: null }],
    ['冒号副标题（无角色词）不当作者', '示例别传 (上卷：补遗).epub', { title: '示例别传 (上卷：补遗)', author: null }],
    ['含连接词的描述子句不当作者', '示例图说 (看图说话，识字).epub', { title: '示例图说 (看图说话，识字)', author: null }]
  ];
  for (const [label, input, expected] of r065Negatives) {
    const first = parseFilename(input);
    check(`R065 反例 ${label}`,
      first.title === expected.title && first.author === expected.author && first.titleSource === 'filename',
      { input, got: first, expected });
  }
  const commaInTitle = parseFilename('示例书名，副题 (陆衡).epub');
  check('R065 反例 括号外正文含逗号的标题不受影响',
    commaInTitle.title === '示例书名，副题' && commaInTitle.author === '陆衡',
    commaInTitle);
  const latinTitleLike = parseFilename('示例卯 (The Art of War, Sun Tzu).epub');
  check('R065 反例 带分隔符但含虚词/描述词的拉丁串不当人名',
    latinTitleLike.title === '示例卯 (The Art of War, Sun Tzu)' && latinTitleLike.author === null,
    latinTitleLike);
  const sixDigitParen = parseFilename('示例年表 (1998, 2003).epub');
  check('R065 反例 纯数字逗号串仍被 AUTHOR_FORBIDDEN 拦下',
    sixDigitParen.title === '示例年表' && sixDigitParen.author === null,
    sixDigitParen);

  // R069（D58 二段炮第二刀）：多段/倒装/嵌套分支的 6 类误抽形状收紧。
  // 全部走形状约束（段长/段数/序数/角色标签），不带人名列或地名词表；括注内被拒后
  // 整条括注留在书名里（parseFilename 的既有行为）。书名与作者全部自造。
  const r069Negatives = [
    ['分类串（段长+并列四字）不当作者', '示例书目 (中国，现代文学史).epub',
      { title: '示例书目 (中国，现代文学史)', author: null }],
    ['地名分号串（无角色词）不当作者', '示例手册 (北京；上海).epub',
      { title: '示例手册 (北京；上海)', author: null }],
    ['无守卫描述串（并列四字短语）不当作者', '示例导读 (拿来即用，附赠导图).epub',
      { title: '示例导读 (拿来即用，附赠导图)', author: null }],
    ['冒号前非角色标签的副题不当作者', '示例著作 (旧城：某甲 著).epub',
      { title: '示例著作 (旧城：某甲 著)', author: null }],
    ['卷次序数串不当作者', '示例合集 (卷一，卷二).epub',
      { title: '示例合集 (卷一，卷二)', author: null }],
    ['西文倒装三段（带后缀词）不当作者', '示例纪事 (Example, Aldo, Jr).epub',
      { title: '示例纪事 (Example, Aldo, Jr)', author: null }]
  ];
  for (const [label, input, expected] of r069Negatives) {
    const first = parseFilename(input);
    const second = parseFilename(input);
    check(`R069 反例 ${label}`,
      first.title === expected.title && first.author === expected.author && first.titleSource === 'filename',
      { input, got: first, expected });
    check(`R069 反例 幂等(${label})`,
      JSON.stringify(first) === JSON.stringify(second),
      { first, second });
  }
  // R069 正例回归：两段西文倒装与中文多人名串仍必须抽中，证明收紧没有一刀切。
  const r069Positives = [
    ['西文两段倒装仍抽中', '示例长日 (Ishiguro, Kazuo).epub',
      { title: '示例长日', author: 'Ishiguro, Kazuo' }],
    ['中文三人名串仍抽中', '示例效率 (陆衡，顾清，沈砚).epub',
      { title: '示例效率', author: '陆衡，顾清，沈砚' }]
  ];
  for (const [label, input, expected] of r069Positives) {
    const first = parseFilename(input);
    const second = parseFilename(input);
    check(`R069 ${label}`,
      first.title === expected.title && first.author === expected.author && first.titleSource === 'filename',
      { input, got: first, expected });
    check(`R069 幂等(${label})`,
      JSON.stringify(first) === JSON.stringify(second),
      { first, second });
  }

  // R072（D44 二段炮余项）：破折号分支的方向判定。西文/中文「作者 - 书名」倒挂才交换，
  // 只复用 normalizeAuthorSegment / AUTHOR_SEGMENT_STOP 等既有守卫；拿不准维持「书名 - 作者」。
  // 断言只绑 parseFilename 公开输入→输出，示例全为自造，不引用真库书名。
  const r072Swapped = [
    ['西文倒挂（人名在左、长标题在右）', 'Larry Tan - The Art of Trading for Beginners.epub',
      { title: 'The Art of Trading for Beginners', author: 'Larry Tan' }],
    ['中文倒挂（短人名在左、长书名在右）', '陆衡 - 城市记忆与日常生活的三十篇随笔.epub',
      { title: '城市记忆与日常生活的三十篇随笔', author: '陆衡' }]
  ];
  for (const [label, input, expected] of r072Swapped) {
    const first = parseFilename(input);
    const second = parseFilename(input);
    check(`R072 ${label}`,
      first.title === expected.title && first.author === expected.author && first.titleSource === 'filename',
      { input, got: first, expected });
    check(`R072 幂等(${label})`,
      JSON.stringify(first) === JSON.stringify(second),
      { first, second });
  }
  // 倒挂写法与正常写法必须归一到同一 title/author（方向判定的目的就是这个等价性）。
  const invertedForm = parseFilename('Larry Tan - The Art of Trading for Beginners.epub');
  const normalForm = parseFilename('The Art of Trading for Beginners - Larry Tan.epub');
  check('R072 倒挂写法与正常写法归一到同一 title/author',
    invertedForm.title === normalForm.title && invertedForm.author === normalForm.author,
    { invertedForm, normalForm });

  const r072Kept = [
    ['正常向（书名在前）不换向', '示例长标题 - 陆衡.epub',
      { title: '示例长标题', author: '陆衡' }],
    ['两侧都像人名时不换向', '顾清 - 陆衡.epub',
      { title: '顾清', author: '陆衡' }],
    ['左段含虚词的拉丁书名不换向', 'The Art of War - Sun Tzu.epub',
      { title: 'The Art of War', author: 'Sun Tzu' }],
    ['左段含数字/站点污染不换向', '示例书名XYZ98765 - 陆衡.epub',
      { title: '示例书名XYZ98765', author: '陆衡' }],
    ['右段带人名括注（描述+作者）不换向', '示例绘卷 - 短篇故事 (陆衡).epub',
      { title: '示例绘卷', author: '短篇故事 (陆衡)' }],
    ['左段带丛书括注不换向', '(示例丛书) 陆衡 - 示例别集.epub',
      { title: '(示例丛书) 陆衡', author: '示例别集' }]
  ];
  for (const [label, input, expected] of r072Kept) {
    const first = parseFilename(input);
    const second = parseFilename(input);
    check(`R072 反例 ${label}`,
      first.title === expected.title && first.author === expected.author && first.titleSource === 'filename',
      { input, got: first, expected });
    check(`R072 反例 幂等(${label})`,
      JSON.stringify(first) === JSON.stringify(second),
      { first, second });
  }

  const dirtyFixtureDir = path.join(here, '..', 'fixtures', 'dirty-names');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mybookshelf-r052-'));
  try {
    const cfg = {
      paths: {
        DATA_DIR: dataDir,
        LEDGER_DIR: path.join(dataDir, 'ledger'),
        BOOKS_DIR: path.join(dataDir, 'ledger', 'books'),
        AUDIT_LOG: path.join(dataDir, 'audit.ndjson')
      }
    };
    const DEFAULT_SCAN_EXTENSIONS = ['.epub', '.pdf', '.mobi', '.azw3', '.fb2', '.md', '.txt', '.docx', '.rtf', '.html'];
    const scanned = await scanner.scan({ BOOK_DIR: dirtyFixtureDir, scanExtensions: DEFAULT_SCAN_EXTENSIONS });
    const firstRun = catalog.reconcile(cfg, scanned.files, null);
    const entries = ledger.list(cfg).filter(b => !b.tombstone);
    const byBase = new Map(entries.map(b => [path.basename(b.path), b]));
    check('R052 dirty-names 经 scanner+reconcile 全部入库且 titleSource=filename',
      firstRun.created === 8 && entries.length === 8 && entries.every(b => b.titleSource === 'filename'),
      { firstRun, count: entries.length });
    check('R052 dirty-names 可见解析结果干净(裸域名/多扩展名/括注作者/状态词)',
      byBase.get('示例书名甲 - libgen.li.epub')?.title === '示例书名甲'
      && byBase.get('示例图谱.epub.pdf')?.title === '示例图谱'
      && byBase.get('示例通论 (陈明远 著) (Z-Library).epub')?.title === '示例通论'
      && byBase.get('示例通论 (陈明远 著) (Z-Library).epub')?.author === '陈明远'
      && byBase.get('[英 阅读完]艾伦 示例传记.epub')?.author === '英',
      {
        a: byBase.get('示例书名甲 - libgen.li.epub'),
        b: byBase.get('示例图谱.epub.pdf'),
        c: byBase.get('示例通论 (陈明远 著) (Z-Library).epub'),
        d: byBase.get('[英 阅读完]艾伦 示例传记.epub')
      });
    const secondRun = catalog.reconcile(cfg, scanned.files, null);
    check('R052 重复 reconcile 无 churn(updated=0)',
      secondRun.updated === 0 && secondRun.unchanged === 8, secondRun);

    const targetFilename = byBase.get('示例研报 (2018, xjdcn) (Z-Library).pdf');
    const targetManual = byBase.get('示例札记 (1) (z-lib.org).epub');
    const targetMeta = byBase.get('示例书名乙 (z-library.sk, 1lib.sk, z-lib.sk).epub');
    ledger.upsert(cfg, { id: targetFilename.id, title: '旧脏标题 (Z-Library)', author: '旧脏作者', titleSource: 'filename' }, targetFilename._rev);
    ledger.upsert(cfg, { id: targetManual.id, title: '手改保留标题', author: '手改作者', titleSource: 'manual' }, targetManual._rev);
    ledger.upsert(cfg, { id: targetMeta.id, title: '元数据标题', author: '元数据作者', titleSource: 'metadata' }, targetMeta._rev);

    const backfillRun = catalog.reconcile(cfg, scanned.files, null);
    const after = new Map(ledger.list(cfg).map(b => [b.id, b]));
    check('R052 reconcile 仅回填 filename 存量条目，manual 与 metadata 原样不动',
      backfillRun.updated === 1
      && after.get(targetFilename.id)?.title === '示例研报'
      && after.get(targetFilename.id)?.author === null
      && after.get(targetManual.id)?.title === '手改保留标题'
      && after.get(targetManual.id)?.author === '手改作者'
      && after.get(targetMeta.id)?.title === '元数据标题'
      && after.get(targetMeta.id)?.author === '元数据作者',
      {
        backfillRun,
        filename: after.get(targetFilename.id),
        manual: after.get(targetManual.id),
        meta: after.get(targetMeta.id)
      });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// R056（D46）：gatekeep 纯函数白盒用例（只绑 duplicate.gatekeep 公开导出）
{
  const reqLocal = createRequire(import.meta.url);
  const { gatekeep } = reqLocal(path.join(here, '..', '..', 'src', 'server', 'duplicate.js'));
  const sampleBooks = [
    { id: 'b1', title: '雾港灯塔手记', author: '林砚舟', hashState: 'verified', size: 102400 },
    { id: 'b2', title: '赤潮年轮', author: '沈砚白', hashState: 'not_local', size: 204800 },
    { id: 'b3', title: 'Quiet Harbor Code', author: 'Dana F. Wexley', hashState: 'unverified', size: 307200 }
  ];

  const exactRes = gatekeep(sampleBooks, '赤潮年轮 - 沈砚白.epub', 204800);
  check('R056 gatekeep 精确键命中判 exists 且 reason=same-key',
    exactRes.verdict === 'exists'
    && exactRes.matchTotal === 1
    && exactRes.matches.length === 1
    && exactRes.matches[0].id === 'b2'
    && exactRes.matches[0].reason === 'same-key'
    && exactRes.matches[0].sizeEqual === true,
    exactRes);

  const normRes = gatekeep(sampleBooks, 'Ｑｕｉｅｔ　Ｈａｒｂｏｒ　Ｃｏｄｅ！ - dana f. wexley (Z-Library).pdf', 999);
  check('R056 gatekeep 全半角/标点/大小写归一化后仍判 exists 且 size 不改 verdict',
    normRes.verdict === 'exists'
    && normRes.matches.length === 1
    && normRes.matches[0].id === 'b3'
    && normRes.matches[0].reason === 'same-key'
    && normRes.matches[0].sizeEqual === false,
    normRes);

  const subTitleRes = gatekeep(sampleBooks, '赤潮年轮全集导读 - 陌生作者.epub', 204800);
  check('R056 gatekeep 书名双向子串判 suspected 且 sizeEqual 仅作提示',
    subTitleRes.verdict === 'suspected'
    && subTitleRes.matches.length === 1
    && subTitleRes.matches[0].id === 'b2'
    && subTitleRes.matches[0].reason === 'title-like'
    && subTitleRes.matches[0].sizeEqual === true,
    subTitleRes);

  const subAuthorRes = gatekeep(sampleBooks, '铁砧与星图 - 沈砚白.epub', null);
  check('R056 gatekeep 作者子串命中判 suspected 且 reason=author-like',
    subAuthorRes.verdict === 'suspected'
    && subAuthorRes.matches.some(item => item.id === 'b2' && item.reason === 'author-like'),
    subAuthorRes);

  const freeRes = gatekeep(sampleBooks, '完全无关的新书 - 未知作者.epub', 102400);
  check('R056 gatekeep 无命中判 free 且 matches=[]、matchTotal=0（同 size 不改 verdict）',
    freeRes.verdict === 'free' && freeRes.matches.length === 0 && freeRes.matchTotal === 0,
    freeRes);

  const manyBooks = Array.from({ length: 12 }, (_, idx) => ({
    id: `m-${String(idx + 1).padStart(2, '0')}`,
    title: `测试专题卷${String(idx + 1).padStart(2, '0')}`,
    author: '批量作者',
    hashState: 'verified',
    size: idx === 10 ? 55555 : 10000 + idx
  }));
  const cappedRes = gatekeep(manyBooks, '测试专题 - 陌生人.epub', 55555);
  check('R056 gatekeep 命中超 8 条时截断为 8 条、matchTotal=12 且 sizeEqual 优先排序',
    cappedRes.verdict === 'suspected'
    && cappedRes.matches.length === 8
    && cappedRes.matchTotal === 12
    && cappedRes.matches[0].id === 'm-11'
    && cappedRes.matches[0].sizeEqual === true,
    { len: cappedRes.matches.length, total: cappedRes.matchTotal, first: cappedRes.matches[0] });
}

// R057（D47）：partnerVault 纯函数与只读白盒用例（只绑 partnerVault 公开导出）
{
  const partnerSrcPath = path.join(here, '..', '..', 'src', 'server', 'partnerVault.js');
  const partnerSrc = fs.readFileSync(partnerSrcPath, 'utf8');
  const forbiddenPartnerApi = /\b(writeFile|appendFile|unlink|rm|rmdir|rename|mkdir|copyFile|readFile|createReadStream|open)\s*(Sync)?\s*\(/;
  check('R057 partnerVault.js 纯只读元数据扫描：不含写删与读文件内容 API',
    !forbiddenPartnerApi.test(partnerSrc),
    partnerSrc.match(forbiddenPartnerApi)?.[0]);

  const reqLocal = createRequire(import.meta.url);
  const partnerVault = reqLocal(partnerSrcPath);
  const { extractBookKey, scanOutputs, matchTier, matchOutputs, listOutputs } = partnerVault;

  check('R057 extractBookKey 无下划线模板返回 null、有下划线按首个 _ 切键',
    extractBookKey('单书认知总结模板.md') === null
    && extractBookKey('划线笔记模板.md') === null
    && extractBookKey('云灯航图_阅读认知总结.md') === '云灯航图'
    && extractBookKey('深空信标_阅读状态_v2.md') === '深空信标'
    && extractBookKey('云灯航图_阅读认知总结.txt') === null);

  check('R057 matchTier 三档按序短路且禁止反向包含与单字子串',
    matchTier('星河挽歌', '星河挽歌') === 'exact'
    && matchTier('Quiet Metric', 'Ｑｕｉｅｔ　Ｍｅｔｒｉｃ！') === 'normalized'
    && matchTier('云灯航图', '远行译丛·云灯航图 (梁星屿)') === 'substring'
    && matchTier('纸城、齿轮与月光', '纸城、齿轮与月光 = Paper City, Gears and Moonlight') === 'substring'
    && matchTier('雾钟全集导读', '雾钟') === null
    && matchTier('深', '深空信标') === null);

  const sampleEntries = [
    { bookKey: '星河挽歌', kind: 'summary', name: '星河挽歌_阅读认知总结.md', relativePath: '03-Book-Summary/星河挽歌_阅读认知总结.md', absolutePath: 'X:\\03-Book-Summary\\星河挽歌_阅读认知总结.md', mtime: '2026-12-04T00:00:00.000Z', size: 12 },
    { bookKey: '星河挽歌', kind: 'history', name: '星河挽歌_画像变化记录.md', relativePath: '04-History/星河挽歌_画像变化记录.md', absolutePath: 'X:\\04-History\\星河挽歌_画像变化记录.md', mtime: '2026-12-04T00:00:00.000Z', size: 14 },
    { bookKey: 'Quiet Metric', kind: 'state', name: 'Quiet Metric_阅读状态快照.md', relativePath: '06-State/Quiet Metric_阅读状态快照.md', absolutePath: 'X:\\06-State\\Quiet Metric_阅读状态快照.md', mtime: '2026-12-04T00:00:00.000Z', size: 16 },
    { bookKey: '云灯航图', kind: 'summary', name: '云灯航图_阅读认知总结.md', relativePath: '03-Book-Summary/云灯航图_阅读认知总结.md', absolutePath: 'X:\\03-Book-Summary\\云灯航图_阅读认知总结.md', mtime: '2026-12-04T00:00:00.000Z', size: 18 },
    { bookKey: '纸城、齿轮与月光', kind: 'history', name: '纸城、齿轮与月光_画像变化记录.md', relativePath: '04-History/纸城、齿轮与月光_画像变化记录.md', absolutePath: 'X:\\04-History\\纸城、齿轮与月光_画像变化记录.md', mtime: '2026-12-04T00:00:00.000Z', size: 20 },
    { bookKey: '雾钟全集导读', kind: 'highlight', name: '雾钟全集导读_原始划线笔记.md', relativePath: '07-Highlights/雾钟全集导读_原始划线笔记.md', absolutePath: 'X:\\07-Highlights\\雾钟全集导读_原始划线笔记.md', mtime: '2026-12-04T00:00:00.000Z', size: 22 },
    { bookKey: '完全无对应书目', kind: 'summary', name: '完全无对应书目_阅读认知总结.md', relativePath: '03-Book-Summary/完全无对应书目_阅读认知总结.md', absolutePath: 'X:\\03-Book-Summary\\完全无对应书目_阅读认知总结.md', mtime: '2026-12-04T00:00:00.000Z', size: 24 }
  ];
  const sampleBooks = [
    { id: 'b-mobi', title: '星河挽歌' },
    { id: 'b-epub', title: '星河挽歌' },
    { id: 'b-norm', title: 'Ｑｕｉｅｔ　Ｍｅｔｒｉｃ！' },
    { id: 'b-prefix', title: '远行译丛·云灯航图' },
    { id: 'b-bilingual', title: '纸城、齿轮与月光 = Paper City, Gears and Moonlight' },
    { id: 'b-short', title: '雾钟' }
  ];
  const matched = matchOutputs(sampleEntries, sampleBooks);
  const byId = new Map(matched.items.map(item => [item.bookId, item]));
  check('R057 matchOutputs 多本同名同挂且 kind 正确、三档命中、反向包含不误挂、total 与 unmatchedCount 分账正确',
    byId.get('b-mobi')?.outputs.length === 2
    && byId.get('b-epub')?.outputs.length === 2
    && byId.get('b-mobi')?.outputs.map(o => o.kind).join(',') === 'summary,history'
    && byId.get('b-norm')?.outputs[0]?.kind === 'state'
    && byId.get('b-prefix')?.outputs[0]?.kind === 'summary'
    && byId.get('b-bilingual')?.outputs[0]?.kind === 'history'
    && !byId.has('b-short')
    && matched.total === 7
    && matched.unmatchedCount === 2,
    { total: matched.total, unmatchedCount: matched.unmatchedCount, ids: Array.from(byId.keys()) });

  const fixturePartnerDir = path.join(here, '..', 'fixtures', 'partner');
  const scanned = scanOutputs(fixturePartnerDir);
  check('R057 scanOutputs 仅扫四子目录且排除模板与非扫描目录',
    scanned.available === true
    && scanned.entries.length === 7
    && scanned.entries.every(e => ['summary', 'history', 'state', 'highlight'].includes(e.kind))
    && scanned.entries.every(e => !e.name.includes('模板') && !e.relativePath.startsWith('01-Skill') && e.name !== '00-README.md'),
    { available: scanned.available, count: scanned.entries.length, names: scanned.entries.map(e => e.relativePath) });

  const missingRes = listOutputs(path.join(here, '..', 'fixtures', '__nonexistent_partner_dir__'), sampleBooks);
  check('R057 listOutputs 目录不存在时降级 available=false、items=[]、total=0 且带 reason',
    missingRes.available === false
    && missingRes.items.length === 0
    && missingRes.total === 0
    && missingRes.unmatchedCount === 0
    && typeof missingRes.reason === 'string' && missingRes.reason.length > 0,
    missingRes);
}

// R059-B：作业写盘健壮性。白盒只绑 src/server/lib/util.js 的 atomicWrite 与 jobManager 的
// 公开行为（save 返回 boolean + 作业对象留原因、run 不抛、失败审计落盘），
// 失败与计时全部用注入的假实现，不依赖真实文件锁、不 sleep 硬等。
{
  const reqLocal = createRequire(import.meta.url);
  const util = reqLocal(path.join(here, '..', '..', 'src', 'server', 'lib', 'util.js'));
  const errors = reqLocal(path.join(here, '..', '..', 'src', 'server', 'errors.js'));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mybookshelf-r059-'));
  const target = path.join(tmpRoot, 'job.json');
  fs.writeFileSync(target, '{"old":true}', 'utf8');

  // 1) EPERM 一次后成功：内容落盘正确，只退避重试了一次
  {
    const waits = [];
    let renameCalls = 0;
    const rename = (from, to) => {
      renameCalls += 1;
      if (renameCalls === 1) {
        const e = new Error('operation not permitted');
        e.code = 'EPERM';
        throw e;
      }
      fs.renameSync(from, to);
    };
    let thrown = null;
    try {
      util.atomicWrite(target, '{"new":1}', { retries: 3, delayMs: 1, wait: (ms) => waits.push(ms), rename });
    } catch (e) { thrown = e; }
    check('R059 atomicWrite 首次 EPERM 后按注入计时退避重试并成功落盘',
      thrown === null && JSON.parse(fs.readFileSync(target, 'utf8')).new === 1
      && renameCalls === 2 && waits.length === 1 && waits[0] > 0,
      { thrown: thrown && thrown.message, renameCalls, waits });
  }

  // 2) 连续 EPERM：抛可识别错误、目标文件保持旧内容、重试次数受控
  {
    fs.writeFileSync(target, '{"old":true}', 'utf8');
    const waits = [];
    let renameCalls = 0;
    const rename = () => {
      renameCalls += 1;
      const e = new Error('operation not permitted');
      e.code = 'EPERM';
      throw e;
    };
    let thrown = null;
    try {
      util.atomicWrite(target, '{"new":1}', { retries: 2, delayMs: 1, wait: (ms) => waits.push(ms), rename });
    } catch (e) { thrown = e; }
    check('R059 atomicWrite 连续 EPERM 抛可识别错误且不写坏目标文件（旧内容仍在）',
      errors.isAppError(thrown) && thrown.code === 'INTERNAL'
      && thrown.detail?.operation === 'atomicWrite' && thrown.detail?.cause === 'EPERM'
      && JSON.parse(fs.readFileSync(target, 'utf8')).old === true
      && renameCalls === 3 && waits.length === 2,
      { code: thrown?.code, detail: thrown?.detail, renameCalls, waits });
  }

  // 3) 非 EPERM/EBUSY 立即失败，不做无意义重试
  {
    let renameCalls = 0;
    let waitCalls = 0;
    const rename = () => {
      renameCalls += 1;
      const e = new Error('no space left on device');
      e.code = 'ENOSPC';
      throw e;
    };
    let thrown = null;
    try {
      util.atomicWrite(target, 'x', { retries: 5, wait: () => { waitCalls += 1; }, rename });
    } catch (e) { thrown = e; }
    check('R059 atomicWrite 非可重试错误（ENOSPC）立即失败不重试',
      errors.isAppError(thrown) && thrown.detail?.cause === 'ENOSPC' && renameCalls === 1 && waitCalls === 0,
      { cause: thrown?.detail?.cause, renameCalls, waitCalls });
  }

  check('R059 atomicWrite 失败后清理临时文件，不留 .tmp- 残骸',
    !fs.readdirSync(tmpRoot).some((name) => name.includes('.tmp-')),
    fs.readdirSync(tmpRoot));

  // 4) JobManager.save：写盘失败降级记录，返回 false 不抛；后续保存成功要清掉原因。
  // 走生产真实包装链 util.writeJSON → atomicWrite（只注入 rename 制造 EPERM），
  // 不注入生产不会产生的 AppError detail 假形状。
  {
    const { JobManager } = reqLocal(path.join(here, '..', '..', 'src', 'server', 'jobManager.js'));
    const jobsDir = path.join(tmpRoot, 'jobs');
    let blockRename = true;
    const rename = (from, to) => {
      if (blockRename) {
        const e = new Error('operation not permitted, rename ' + from + ' -> ' + to);
        e.code = 'EPERM';
        throw e;
      }
      fs.renameSync(from, to);
    };
    const write = (file, obj) => util.writeJSON(file, obj, { retries: 0, wait: () => {}, rename });
    const manager = new JobManager({ paths: { JOBS_DIR: jobsDir }, readOnly: false }, { writeJSON: write });
    const job = { jobId: 'job_r059_save', type: 'metadata-scan', status: 'running', progress: {}, createdAt: '', updatedAt: '' };
    let saveResult = null;
    let saveThrown = null;
    try { saveResult = manager.save(job); } catch (e) { saveThrown = e; }
    const auditFile = path.join(jobsDir, 'job-save-errors.ndjson');
    const auditLines = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean) : [];
    check('R059 JobManager.save 写盘失败不抛、返回 false、原因留在作业对象与失败审计',
      saveThrown === null && saveResult === false
      && job.saveError?.cause === 'EPERM' && job.saveError?.operation === 'atomicWrite'
      && auditLines.length === 1 && JSON.parse(auditLines[0]).jobId === 'job_r059_save'
      && JSON.parse(auditLines[0]).code === 'INTERNAL'
      && JSON.parse(auditLines[0]).cause === 'EPERM',
      { saveThrown: saveThrown && saveThrown.message, saveResult, saveError: job.saveError, auditLines });

    blockRename = false;
    const recovered = manager.save(job);
    const persisted = JSON.parse(fs.readFileSync(manager.path('job_r059_save'), 'utf8'));
    check('R059 JobManager.save 恢复后成功落盘、清除 saveError 且落盘内容不含该字段',
      recovered === true && job.saveError === null
      && persisted.status === 'running'
      && !Object.prototype.hasOwnProperty.call(persisted, 'saveError'),
      { recovered, saveError: job.saveError, persisted });
  }

  // 5) JobManager.run：全程写盘失败也不让异常逃出调用方（后端进程不得因此退出）
  {
    const { JobManager } = reqLocal(path.join(here, '..', '..', 'src', 'server', 'jobManager.js'));
    const jobsDir = path.join(tmpRoot, 'jobs-fail');
    const rename = () => {
      const e = new Error('resource busy or locked');
      e.code = 'EBUSY';
      throw e;
    };
    const write = (file, obj) => util.writeJSON(file, obj, { retries: 0, wait: () => {}, rename });
    const manager = new JobManager({ paths: { JOBS_DIR: jobsDir }, readOnly: false }, { writeJSON: write });
    const job = { jobId: 'job_r059_run', type: 'local-hash', status: 'queued', progress: {}, createdAt: '', updatedAt: '' };
    let thrown = null;
    let result = null;
    try { result = await manager.run(job, async () => ({ ok: true })); } catch (e) { thrown = e; }
    check('R059 JobManager.run 写盘全失败不抛异常，作业如实标 failed + INTERNAL(save)',
      thrown === null && result?.status === 'failed'
      && result?.error?.code === 'INTERNAL' && result?.error?.detail?.stage === 'save'
      && result?.saveError?.cause === 'EBUSY',
      { thrown: thrown && thrown.message, status: result?.status, error: result?.error, saveError: result?.saveError });
  }

  // 6) R064：写盘失败原因经 get() 对外可见（剥 path/cause），恢复成功回 null，未知 id 仍 NOT_FOUND。
  // 从 create() 入手让 job 真正落盘：get() 只读磁盘，不靠内存登记表。
  {
    const { JobManager } = reqLocal(path.join(here, '..', '..', 'src', 'server', 'jobManager.js'));
    const jobsDir = path.join(tmpRoot, 'jobs-visibility');
    let blockRename = false;
    const rename = (from, to) => {
      if (blockRename) {
        const e = new Error('operation not permitted, rename ' + from + ' -> ' + to);
        e.code = 'EPERM';
        throw e;
      }
      fs.renameSync(from, to);
    };
    const write = (file, obj) => util.writeJSON(file, obj, { retries: 0, wait: () => {}, rename });
    const manager = new JobManager({ paths: { JOBS_DIR: jobsDir }, readOnly: false }, { writeJSON: write });
    const job = manager.create('metadata-scan', { root: 'sandbox' });

    blockRename = true;
    const saveResult = manager.save(job);
    const degradedView = manager.get(job.jobId);
    const degradedKeys = Object.keys(degradedView.saveError || {});
    check('R064 写盘失败后 get() 返回 saveError（code/at/operation/attempts 齐全）且不含 path/cause',
      saveResult === false
      && degradedView.saveError?.code === 'INTERNAL'
      && typeof degradedView.saveError?.message === 'string' && degradedView.saveError.message.length > 0
      && !!degradedView.saveError?.at && degradedView.saveError?.operation === 'atomicWrite'
      && !degradedKeys.includes('path') && !degradedKeys.includes('cause'),
      { saveResult, degradedView, degradedKeys });

    blockRename = false;
    const recovered = manager.save(job);
    const recoveredView = manager.get(job.jobId);
    const persisted = JSON.parse(fs.readFileSync(manager.path(job.jobId), 'utf8'));
    check('R064 恢复写盘成功后 get() 的 saveError 回 null，盘面 JSON 无 saveError 键',
      recovered === true && recoveredView.saveError === null
      && !Object.prototype.hasOwnProperty.call(persisted, 'saveError'),
      { recovered, saveError: recoveredView.saveError, persistedKeys: Object.keys(persisted) });

    let missingThrown = null;
    try { manager.get('job_r064_missing'); } catch (e) { missingThrown = e; }
    check('R064 不存在的 jobId 仍抛 NOT_FOUND（合并逻辑不吞该语义）',
      missingThrown?.code === 'NOT_FOUND',
      { thrownCode: missingThrown && missingThrown.code });
  }

  // 7) R071：saveErrors 表按终态清理。对外只绑 get() 视图（公开读面），
  //    不直接断言私有 Map，避免把实现细节写进测试。
  {
    const { JobManager } = reqLocal(path.join(here, '..', '..', 'src', 'server', 'jobManager.js'));
    const jobsDir = path.join(tmpRoot, 'jobs-terminal');
    let blockRename = false;
    const rename = (from, to) => {
      if (blockRename) {
        const e = new Error('resource busy or locked, rename ' + from + ' -> ' + to);
        e.code = 'EBUSY';
        throw e;
      }
      fs.renameSync(from, to);
    };
    const write = (file, obj) => util.writeJSON(file, obj, { retries: 0, wait: () => {}, rename });
    const manager = new JobManager({ paths: { JOBS_DIR: jobsDir }, readOnly: false }, { writeJSON: write });

    const seenInFlight = [];
    const runToTerminal = async (type) => {
      const job = manager.create(type, {});
      blockRename = true;
      await manager.run(job, async () => {
        // 在飞时写盘已降级：get() 必须看得到原因（R064 语义不回归）
        seenInFlight.push(manager.get(job.jobId).saveError?.code || null);
        return { ok: true };
      });
      blockRename = false;
      return job;
    };

    const terminalJobs = [];
    for (let i = 0; i < 5; i++) terminalJobs.push(await runToTerminal(i % 2 ? 'local-hash' : 'metadata-scan'));
    const terminalViews = terminalJobs.map(j => manager.get(j.jobId));

    check('R071 作业仍在飞时 get() 仍能看到写盘降级（终态清理不提前吞掉失败原因）',
      seenInFlight.length === 5 && seenInFlight.every(c => c === 'INTERNAL'), { seenInFlight });
    // 盘面写不进去时磁盘记录仍是 queued，这是既有降级语义，不在本断言范围内；
    // 这里只绑对外可见的 saveError 是否随终态出表。
    check('R071 连续 5 个作业进终态后 get() 的 saveError 全为 null（终态条目不累积驻留）',
      terminalViews.every(v => v.saveError === null),
      { saveErrors: terminalViews.map(v => v.saveError) });
    check('R071 终态清理不改变调用方可见的作业对象：run 失败原因仍留在 job.saveError',
      terminalJobs.every(j => j.status === 'failed' && j.error?.code === 'INTERNAL'
        && j.error?.detail?.stage === 'save' && j.saveError?.code === 'INTERNAL' && j.saveError?.cause === 'EBUSY'),
      { last: { status: terminalJobs.at(-1).status, saveError: terminalJobs.at(-1).saveError } });
  }

  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\n白名单测试: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
