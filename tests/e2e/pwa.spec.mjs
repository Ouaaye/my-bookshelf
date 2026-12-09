import { test, expect } from '@playwright/test';
import { gotoApp, waitForServiceWorker } from './helpers.mjs';

// PWA 用户可见行为：安装信息（manifest/图标）可取、离线能打开页面壳并明确提示后端未连接。
// 不检查缓存实现细节（哪些 URL 进了 Cache Storage），只断浏览器能加载到的结果。
test.describe('PWA', () => {
  test.use({ serviceWorkers: 'allow' });

  // 测试结束前主动注销 SW、清掉离线壳缓存，别让浏览器上下文关闭时等一个还在跑的 worker。
  test.afterEach(async ({ page }) => {
    if (page.isClosed()) return;
    await page.evaluate(async () => {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.unregister()));
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }).catch(() => {});
  });

  test('manifest 声明 192/512 PNG 图标，浏览器能加载出对应尺寸', async ({ page }) => {
    await gotoApp(page);

    const manifest = await page.evaluate(async () => (await fetch('manifest.webmanifest')).json());
    expect(manifest.display).toBe('standalone');

    for (const size of [192, 512]) {
      const icon = manifest.icons.find((item) => item.src.includes(`icon-${size}.png`));
      expect(icon, `manifest 应声明 ${size}x${size} PNG 图标`).toBeTruthy();
      expect(icon.sizes).toBe(`${size}x${size}`);
      expect(icon.type).toBe('image/png');

      const loaded = await page.evaluate(async (src) => {
        const res = await fetch(src);
        if (!res.ok) return { status: res.status };
        const bytes = new Uint8Array(await res.arrayBuffer());
        const signature = [137, 80, 78, 71, 13, 10, 26, 10];
        const isPng = signature.every((byte, index) => bytes[index] === byte);
        const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = url;
        });
        URL.revokeObjectURL(url);
        return { status: res.status, isPng, width: img.naturalWidth, height: img.naturalHeight };
      }, icon.src);

      expect(loaded.status).toBe(200);
      expect(loaded.isPng).toBe(true);
      expect([loaded.width, loaded.height]).toEqual([size, size]);
    }
  });

  test('service worker 用同源 /sw.js 注册并接管页面', async ({ page }) => {
    await gotoApp(page);
    const info = await waitForServiceWorker(page);
    const origin = new URL(page.url()).origin;
    const scope = new URL(info.scope);

    expect(info.controlled).toBe(true);
    expect(scope.origin).toBe(origin);
    expect(scope.pathname).toBe('/');
    expect(new URL(await page.evaluate(() => navigator.serviceWorker.controller.scriptURL)).pathname).toBe('/sw.js');
  });

  test('离线打开页面壳能加载并提示「后端未连接」，不白屏', async ({ page, context }) => {
    await gotoApp(page);
    await waitForServiceWorker(page);

    await context.setOffline(true);
    try {
      await page.reload({ waitUntil: 'domcontentloaded' });

      const banner = page.locator('#backendBanner');
      await expect(banner).toBeVisible();
      await expect(banner).toContainText('后端未连接');
      await expect(page.locator('header.topbar')).toBeVisible();
      await expect(page.locator('#viewtabs')).toBeVisible();
    } finally {
      await context.setOffline(false);
    }
  });
});
