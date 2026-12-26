'use strict';
/* Edge headless CDP screenshot — login token localStorage mein daal kar dashboard. */
const fs = require('fs');
const [url, token, out] = process.argv.slice(2);
async function main() {
  const list = await (await fetch('http://localhost:9223/json/list')).json();
  const page = list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  await new Promise((r) => { ws.onopen = r; });
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  await new Promise((r) => setTimeout(r, 1800));
  if (token === '-') { await send('Runtime.evaluate',{expression:"localStorage.removeItem('alfa_token');location.reload()"}); await new Promise((r)=>setTimeout(r,1800)); } else if (token) {
    await send('Runtime.evaluate', { expression: `localStorage.setItem('alfa_token','${token}');location.reload()` });
    await new Promise((r) => setTimeout(r, 2200));
  }
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('screenshot:', out);
  ws.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
