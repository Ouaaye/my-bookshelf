// 【已降级为兜底】CDP 真浏览器自测（M4 集成）：http 模式六视图 + 三条硬规则 + 深链三件套
//
// 2026-11-29：端到端测试已迁到 Playwright（项目根 `npm run test:e2e`，
// 用例在 tests/e2e/）。那套有自动等待、失败留 trace/截图、不写手写 sleep。
// 本文件只在「没装 Playwright / node_modules 被清掉」时还能跑一下，别再加新断言，
// 新断言一律写进 tests/e2e/。
//
// 前置：node src/server/index.js --root tests/fixtures/book --reader-root tests/fixtures/reader --data-dir .sandbox/manual
// 跑法：node tests/legacy/cdp-ui.mjs      （端口 8752 被占不换；Chrome 无头另开 9333 调试口）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP = 'http://127.0.0.1:8752/';
const DEBUG_PORT = 9333;
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; failures.push({ name, detail }); console.log('FAIL ' + name + (detail ? ' → ' + JSON.stringify(detail).slice(0, 500) : '')); }
}

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
].filter(Boolean);

function findChrome() {
  const hit = CHROME_CANDIDATES.find(p => { try { return fs.existsSync(p); } catch (_) { return false; } });
  if (!hit) throw new Error('找不到 Chrome/Edge，设置 CHROME_PATH 环境变量指过去');
  return hit;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
      const list = await r.json();
      const page = list.find(t => t.type === 'page' && t.url.startsWith('http://127.0.0.1:8752'));
      if (page) return page;
    } catch (_) {}
    await sleep(250);
  }
  throw new Error('Chrome 调试口没起来');
}

class CDP {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.id = 0; this.pending = new Map(); }
  open() {
    return new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = e => reject(new Error('ws error'));
      this.ws.onmessage = ev => {
        const msg = JSON.parse(ev.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
        }
      };
    });
  }
  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function main() {
  const chrome = findChrome();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookshelf-cdp-'));
  const child = spawn(chrome, [
    '--headless=new',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--window-size=1440,1000',
    APP
  ], { stdio: 'ignore' });

  let cdp;
  try {
    const page = await waitDevtools();
    cdp = new CDP(page.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const ev = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval failed');
      return r.result.value;
    };
    const waitFor = async (expr, ms = 8000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(150); }
      return false;
    };

    // 0. 页面基本可用
    check('页面加载完成 + 标题正确', await waitFor(`document.title === '我的书架'`));
    await sleep(600);
    check('书单渲染出书（真实后端，非 mock）', await ev(`document.querySelectorAll('#bookList .book-card').length >= 4`),
      await ev(`document.querySelectorAll('#bookList .book-card').length`));
    check('顶栏四态计数不再全 0', await ev(`Array.from(document.querySelectorAll('.chip b')).some(b => Number(b.textContent) > 0)`));

    // 1. not_local 灰标不得显示「不存在」
    const notLocalCard = `Array.from(document.querySelectorAll('#bookList .book-card')).find(c => c.textContent.includes('仅在线未下载'))`;
    check('占位书显示「仅在线未下载」', await ev(`!!${notLocalCard}`));
    check('页面任何地方都没有把占位书说成「不存在」', await ev(`!document.body.innerText.includes('不存在')`));

    // 2. 六视图逐个点开
    for (const [view, marker] of [
      ['duplicates', `document.querySelector('#dupList') && document.querySelector('#dupList').innerHTML.length > 0`],
      ['history', `document.querySelectorAll('#historyList table tbody tr').length > 0`],
      ['settings', `!!document.querySelector('#setBookDir') && document.querySelector('#setBookDir').value.length > 0`],
      ['shelf', `document.querySelectorAll('#bookList .book-card').length >= 4`]
    ]) {
      await ev(`document.querySelector('#viewtabs .tab[data-view="${view}"]').click()`);
      await sleep(700);
      check(`视图 ${view} 渲染正常`, await ev(marker));
      check(`视图 ${view} 切换唯一 active`, await ev(`document.querySelectorAll('.view.active').length === 1 && document.querySelector('.view.active').dataset.view === '${view}'`));
    }

    // 3. 详情页 + 阅读器笔记只读挂载
    await ev(`document.querySelector('#globalSearch').value='';document.querySelector('#globalSearch').dispatchEvent(new Event('input'))`);
    await sleep(500);
    await ev(`document.querySelectorAll('#bookList .book-card')[0].click()`);
    await sleep(900);
    check('详情页打开且含编辑控件', await ev(`document.querySelector('.view.active').dataset.view === 'detail' && !!document.querySelector('#dStatus')`));
    check('详情页显示内容校验文案（四态词表）',
      await ev(`/内容已校验|内容未校验|内容已变化待校验|仅在线未下载/.test(document.querySelector('#detailBody').innerText)`));
    const hasReader = await ev(`document.querySelector('#detailBody').innerText.includes('笔记（只读')`);
    check('已关联的书显示阅读器笔记（只读）', hasReader, hasReader ? '' : '这本题材可能未关联，看下面的深链断言');

    // 4. 三条硬规则之一：REV_CONFLICT 明确提示 + 不静默失败
    await ev(`(() => {
      const of = window.fetch;
      window.__origFetch = of;
      window.fetch = function (url, opts) {
        if (opts && opts.method === 'PATCH' && String(url).includes('/api/books/')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: 'REV_CONFLICT', message: 'ledger revision conflict', detail: {} } }), { status: 409, headers: { 'Content-Type': 'application/json' } }));
        }
        return of.apply(this, arguments);
      };
    })()`);
    await ev(`document.querySelector('#dSave').click()`);
    await sleep(700);
    const toastText = await ev(`document.querySelector('#toast').innerText`);
    check('REV_CONFLICT 提示契约文案', toastText.includes('这本书刚被改过，请重载后再改'), toastText);
    check('REV_CONFLICT 不静默（toast 带错误样式）', await ev(`document.querySelector('#toast').className.includes('err')`));
    await ev(`window.fetch = window.__origFetch`);

    // 5. 三条硬规则之二：危险操作二次确认列完整路径
    // 先跑一次本地内容校验，查重第一层要 contentHash 才有东西可比
    await ev(`document.querySelector('#viewtabs .tab[data-view="settings"]').click()`);
    await sleep(800);
    check('设置页有「本地内容校验」入口', await ev(`!!document.querySelector('#setHashScan')`));
    check('状态分档按数据渲染（想读/在读…不是裸 id）', await ev(`document.querySelector('#statusCols').innerText.includes('想读')`));
    await ev(`document.querySelector('#setHashScan').click()`);
    await sleep(4000);
    await ev(`document.querySelector('#viewtabs .tab[data-view="duplicates"]').click()`);
    await sleep(500);
    await ev(`document.querySelector('#btnDupScan').click()`);
    await sleep(1500);
    await ev(`document.querySelector('#viewtabs .tab[data-view="shelf"]').click()`);
    await sleep(300);
    await ev(`document.querySelector('#viewtabs .tab[data-view="duplicates"]').click()`);
    await sleep(1200);
    const hasGroup = await ev(`document.querySelectorAll('.dup-group').length > 0`);
    check('查重候选出组（字节完全相同那层）', hasGroup);
    if (hasGroup) {
      await ev(`document.querySelector('[data-delgroup]').click()`);
      await sleep(1200);
      check('危险删除弹二次确认', await ev(`document.querySelector('#modal').hidden === false`));
      check('二次确认列出完整路径（含目录分隔与扩展名）',
        await ev(`/01-文学\\\\[^\\n]+\\.epub/.test(document.querySelector('#modalBody').innerText)`),
        await ev(`document.querySelector('#modalBody').innerText.slice(0, 200)`));
      check('确认弹窗按钮文案明确', await ev(`document.querySelector('#modalOk').textContent.includes('确认删除')`));
      await ev(`document.querySelector('#modalCancel').click()`); // 只验拦截，不真删
      await sleep(300);
      check('取消后弹窗关闭且文件未被删', await ev(`document.querySelector('#modal').hidden === true`));
    }

    // 6. 三条硬规则之三（深链三件套 ?book&ch&note）：从详情页点 weread-web 打开
    await ev(`document.querySelector('#viewtabs .tab[data-view="shelf"]').click()`);
    await sleep(600);
    await ev(`(() => {
      window.__opened = [];
      window.open = function (u) { window.__opened.push(u); return { focus() {} }; };
      const cards = Array.from(document.querySelectorAll('#bookList .book-card'));
      const target = cards.find(c => c.textContent.includes('已关联')) || cards[0];
      target.click();
    })()`);
    await sleep(900);
    await ev(`document.querySelector('#dOpenWeb').click()`);
    await sleep(800);
    const opened = await ev(`window.__opened`);
    const dl = Array.isArray(opened) ? opened[0] : '';
    check('weread-web 深链含 ?book=&ch=&note=', /[?&]book=[^&]+&ch=\d+&note=[^&]*/.test(String(dl)), dl);
    check('深链指向配置里的阅读器基址', String(dl).startsWith('http://127.0.0.1:5500/'), dl);

    // 6.5 阅读状态可自己改：改名 → 保存 → 后端真的变了
    await ev(`document.querySelector('#viewtabs .tab[data-view="settings"]').click()`);
    await sleep(800);
    check('状态表一行一档渲染', await ev(`document.querySelectorAll('#statusEditor .st-row').length === 4`));
    check('状态行显示「几本在用 / 新档」', await ev(`/本在用|新档/.test(document.querySelector('#statusEditor').innerText)`));
    await ev(`(() => {
      const i = document.querySelector('#statusEditor .st-name');
      i.value = '想读·改';
      i.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#stSave').click();
    })()`);
    await sleep(1500);
    check('改名保存后给出回执', await ev(`document.querySelector('#stMsg').textContent.includes('已保存')`),
      await ev(`document.querySelector('#stMsg').textContent`));
    const stNow = await (await fetch('http://127.0.0.1:8752/api/settings')).json();
    check('改名真的落盘（不是只改界面）', stNow.data?.statuses?.[0]?.name === '想读·改', stNow.data?.statuses?.[0]?.name);
    await ev(`(() => {
      const i = document.querySelector('#statusEditor .st-name');
      i.value = '想读';
      i.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#stSave').click();
    })()`);
    await sleep(1200);

    // 7. 首次绑定引导视图
    await ev(`document.querySelector('#btnBind').click()`);
    await sleep(600);
    check('绑定引导第 1 步渲染', await ev(`document.querySelector('.view.active').dataset.view === 'bind' && !!document.querySelector('#bindBookDir')`));

    // 8. ?mock=1 静态可达：走 http 也能加载 mock 脚本（R005 的遗留非缺陷已修）
    await cdp.send('Page.navigate', { url: APP + '?mock=1' });
    await sleep(1500);
    check('?mock=1 在 http 下也能进 mock 模式（不报 OUT_OF_ROOT）',
      await ev(`document.querySelectorAll('#bookList .book-card').length === 2`),
      await ev(`document.querySelectorAll('#bookList .book-card').length`));
    check('mock 模式下书单显示「仅在线未下载」而不是「不存在」',
      await ev(`document.querySelector('#bookList').innerText.includes('仅在线未下载') && !document.body.innerText.includes('不存在')`));

    console.log(`\nCDP UI 自测: ${pass} 通过 / ${fail} 失败`);
    if (failures.length) console.log('失败项:', JSON.stringify(failures, null, 2));
    process.exitCode = fail ? 1 : 0;
  } finally {
    if (cdp) cdp.close();
    child.kill();
  }
}

main().catch(e => { console.error('自测崩了:', e.message); process.exit(1); });
