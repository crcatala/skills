// node render.mjs FIRST LAST OUT RES   (RES: 720 or 1080)
// One headless Chromium per call; renders frames FIRST..LAST into OUT/f_####.png.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const [first, last, out, res = '720'] = process.argv.slice(2);
const [width, height] = { 720: [1280, 720], 1080: [1920, 1080] }[res];
const root = path.dirname(new URL(import.meta.url).pathname);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary' };
const server = http.createServer((req, resp) => {
  const file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { resp.writeHead(404); return resp.end(); }
  resp.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(resp);
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const started = Date.now();
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.error('page error:', e.message));
await page.goto(`http://127.0.0.1:${server.address().port}/index.html?w=${width}&h=${height}`);
await page.waitForFunction(() => window.ready === true, null, { timeout: 120000 });
const ready = Date.now();
console.error(`gl: ${await page.evaluate(() => window.glRenderer)}; browser+scene ready in ${(ready - started) / 1000}s`);
fs.mkdirSync(out, { recursive: true });
const canvas = page.locator('canvas');
for (let n = Number(first); n <= Number(last); n++) {
  await page.evaluate((f) => window.renderFrame(f), n);
  await canvas.screenshot({ path: path.join(out, `f_${String(n).padStart(4, '0')}.png`) });
}
console.error(`${Number(last) - Number(first) + 1} frames in ${(Date.now() - ready) / 1000}s after ready`);
await browser.close();
server.close();
