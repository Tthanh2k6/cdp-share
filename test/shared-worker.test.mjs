import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import puppeteer from 'puppeteer-core';
import { startCdpShare } from '../src/index.mjs';
import { cap, freePort, launchUpstream, rawCdp, sleep } from './helpers.mjs';

// Chrome crashes when a client attaches to a shared worker that has ended: https://issues.chromium.org/issues/578393908
describe('shared workers', () => {
  let up, share, site, base;
  before(async () => {
    site = http.createServer((req, res) => {
      const js = req.url === '/worker.js';
      res.writeHead(200, { 'content-type': js ? 'text/javascript' : 'text/html' });
      res.end(js ? 'onconnect = (e) => e.ports[0].postMessage(1);'
        : '<title>waiting</title><script>const w = new SharedWorker("/worker.js"); w.port.onmessage = () => { document.title = "answered"; };</script>');
    });
    await new Promise((r) => site.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${site.address().port}`;
    up = await launchUpstream();
    share = await startCdpShare({ chrome: up.wsUrl, port: await freePort() });
  });
  after(async () => {
    await share?.close().catch(() => {});
    await up?.close();
    site?.closeAllConnections?.();
    site?.close();
  });

  const autoAttach = async () => {
    const c = await rawCdp(`${share.url.replace('http', 'ws')}/devtools/browser`);
    await cap(c.send('Target.setDiscoverTargets', { discover: true }), 8000, 'setDiscoverTargets');
    await cap(c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }), 8000, 'setAutoAttach');
    return c;
  };

  it('a client can connect after a shared worker ended, and shared workers still run', async () => {
    const a = await autoAttach();
    const { targetId } = (await a.send('Target.createTarget', { url: `${base}/` })).result;
    let title;
    for (let i = 0; i < 40 && title !== 'answered'; i++) {
      await sleep(100);
      title = (await a.send('Target.getTargetInfo', { targetId })).result.targetInfo.title;
    }
    assert.equal(title, 'answered', 'the shared worker is not left paused');

    await a.send('Target.closeTarget', { targetId }); // the last page using the worker: the worker ends
    await sleep(700);
    const b = await autoAttach(); // Chrome used to crash here
    assert.ok((await cap(b.send('Browser.getVersion'), 8000, 'Browser.getVersion')).result, 'Chrome is still running');
    a.close();
    b.close();
  });

  it('a running shared worker is not listed, and attaching to it by id is refused', async () => {
    const direct = await rawCdp(up.wsUrl); // straight to Chrome, to learn the worker's id
    const a = await autoAttach();
    const { targetId } = (await a.send('Target.createTarget', { url: `${base}/` })).result;
    let worker;
    for (let i = 0; i < 40 && !worker; i++) {
      await sleep(100);
      worker = (await direct.send('Target.getTargets')).result.targetInfos.find((t) => t.type === 'shared_worker');
    }
    assert.ok(worker, 'Chrome runs the shared worker');
    const seen = (await a.send('Target.getTargets')).result.targetInfos;
    assert.ok(seen.some((t) => t.targetId === targetId));
    assert.ok(!seen.some((t) => t.type === 'shared_worker'));
    const att = await a.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
    assert.equal(att.error?.code, -32602);
    await a.send('Target.closeTarget', { targetId });
    a.close();
    direct.close();
  });

  it('Puppeteer connects while a shared worker is running', async () => {
    const a = await autoAttach();
    const { targetId } = (await a.send('Target.createTarget', { url: `${base}/` })).result;
    await sleep(500);
    const browser = await cap(puppeteer.connect({ browserWSEndpoint: `${share.url.replace('http', 'ws')}/devtools/browser`, defaultViewport: null }), 8000, 'puppeteer.connect');
    const page = (await browser.pages()).find((p) => p.url() === `${base}/`);
    assert.equal(await cap(page.title(), 5000, 'page.title'), 'answered');
    await browser.disconnect();
    await a.send('Target.closeTarget', { targetId });
    a.close();
  });
});
