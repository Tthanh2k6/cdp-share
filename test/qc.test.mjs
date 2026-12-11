import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { it } from 'node:test';
import { killVerifiedStaleDaemon, startCdpShare } from '../src/index.mjs';
import { WS_GUID, WsConnection } from '../src/ws.mjs';
import { freePort, rawCdp, sleep } from './helpers.mjs';

async function upstream(t, secure = false) {
  const cert = fs.readFileSync(new URL('./fixtures/localhost-cert.pem', import.meta.url));
  const server = secure ? https.createServer({ cert, key: fs.readFileSync(new URL('./fixtures/localhost-key.pem', import.meta.url)) }) : http.createServer();
  const sockets = new Set();
  const messages = [];
  server.on('request', (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/json/protocol' ? { domains: [] } : { id: 'page' }));
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const ws = new WsConnection(socket);
    ws.onMessage = (raw) => {
      const m = JSON.parse(raw);
      messages.push(m);
      const result = m.method === 'Browser.getVersion' ? { product: 'TestChrome' }
        : m.method.startsWith('Target.attachTo') ? { sessionId: 'session' } : {};
      ws.send(JSON.stringify({ id: m.id, result }));
    };
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  return { url: `${secure ? 'wss' : 'ws'}://127.0.0.1:${server.address().port}/devtools/browser/test`, sockets, messages, cert };
}

it('QC: stale daemon verification matches whitespace and the exact port', async (t) => {
  const port = await freePort();
  let command = '';
  const killed = [];
  t.mock.method(childProcess, 'execFileSync', (file) => file === 'powershell' ? `123456|${command}` : file === 'lsof' ? '123456\n' : command);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(process, 'kill', (pid) => { killed.push(pid); });
  for (const suffix of [`--port ${port}0`, `--ports ${port}`, `--port ${port + 1}`]) {
    command = `node cli.mjs __daemon ${suffix}`;
    assert.equal(await killVerifiedStaleDaemon(port), false);
  }
  for (const whitespace of [' ', '\t', '   ']) {
    command = `node cli.mjs __daemon --port${whitespace}${port} --token auto`;
    assert.equal(await killVerifiedStaleDaemon(port), true);
  }
  assert.deepEqual(killed, [123456, 123456, 123456]);
});

for (const invalidPort of [false, true]) {
  it(`QC: closes upstream when listen ${invalidPort ? 'throws' : 'emits EADDRINUSE'}`, async (t) => {
    const up = await upstream(t);
    let lost = 0;
    await assert.rejects(startCdpShare({ chrome: up.url, port: invalidPort ? -1 : Number(new URL(up.url).port), reconnectMs: 100, onUpstreamLost: () => lost++ }), invalidPort ? { code: 'ERR_SOCKET_BAD_PORT' } : { code: 'EADDRINUSE' });
    for (let i = 0; i < 50 && up.sockets.size; i++) await sleep(10);
    assert.equal(up.sockets.size, 0, 'failed startup must release upstream socket');
    assert.equal(lost, 0, 'failed startup must not start recovery');
  });
}

it('QC: blocks browser target attachments before forwarding, including session-scoped requests', async (t) => {
  const up = await upstream(t);
  const share = await startCdpShare({ chrome: up.url, port: 0, excludeUrl: 'secret' });
  t.after(() => share.close());
  const c = await rawCdp(share.wsUrl);
  t.after(() => c.close());
  const attached = await c.send('Target.attachToTarget', { targetId: 'public', flatten: true });
  for (const sessionId of [undefined, attached.result.sessionId]) {
    const reply = await c.send('Target.attachToBrowserTarget', {}, sessionId);
    assert.equal(reply.error?.code, -32000);
    assert.match(reply.error.message, /blocked/i);
  }
  assert.equal(up.messages.some((m) => m.method === 'Target.attachToBrowserTarget'), false);
});

it('QC: wss upstream supports CDP and HTTPS passthrough', async (t) => {
  const up = await upstream(t, true);
  const previousCa = https.globalAgent.options.ca;
  https.globalAgent.options.ca = up.cert;
  t.after(() => { https.globalAgent.options.ca = previousCa; });
  const share = await startCdpShare({ chrome: up.url, port: 0, connectTimeoutMs: 2000 });
  t.after(() => share.close());
  const c = await rawCdp(share.wsUrl);
  t.after(() => c.close());
  assert.equal((await c.send('Browser.getVersion')).result.product, 'TestChrome');
  const protocol = await fetch(`${share.url}/json/protocol`);
  assert.equal(protocol.status, 200);
  assert.deepEqual(await protocol.json(), { domains: [] });
  const created = await fetch(`${share.url}/json/new`, { method: 'PUT' });
  assert.equal(created.status, 200);
  assert.equal((await created.json()).id, 'page');
});
