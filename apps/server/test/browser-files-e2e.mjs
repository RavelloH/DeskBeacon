import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function runBrowserFilesE2e({ request, secondAgent, deviceId, scratch }) {
  const synthetic = randomBytes(128 * 1024);
  const downloaded = Buffer.from(synthetic.toString('base64'), 'utf8');
  const digest = createHash('sha256').update(synthetic).digest('hex');
  const downloadDigest = createHash('sha256').update(downloaded).digest('hex');
  const localPath = join(scratch, 'synthetic-upload.bin');
  await writeFile(localPath, synthetic);
  let observedUpload;
  let outboundRequests = 0;
  const fixture = createServer(async (incoming, response) => {
    if (incoming.url === '/inbound' && incoming.method === 'POST') {
      const chunks = [];
      for await (const bytes of incoming) chunks.push(bytes);
      observedUpload = Buffer.concat(chunks);
      return response.end('Fixture upload received');
    }
    if (incoming.url === '/outbound.txt') {
      outboundRequests++;
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
        'content-disposition': 'attachment; filename="synthetic-download.txt"', 'content-length': downloaded.length });
      return response.end(downloaded);
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><title>DeskBeacon file fixture</title>
     <label for="pick">Choose synthetic file</label><input id="pick" type="file">
     <a href="/outbound.txt" download="synthetic-download.txt">Download synthetic file</a><p id="state"></p>
     <script>document.querySelector('#pick').addEventListener('change', async event => {
      const answer = await fetch('/inbound', { method: 'POST', body: event.target.files[0] });
      document.querySelector('#state').textContent = await answer.text();
     })</script>`);
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  let id = 6000;
  async function browser(action, args = {}, { invoke = request, error } = {}) {
    const reply = await invoke('tools/call', { name: 'browser', arguments: { action, deviceId, args } }, ++id);
    assert.equal(reply.status, 200);
    const line = reply.raw.split(/\r?\n/).find(row => row.startsWith('data: '));
    const result = JSON.parse(line ? line.slice(6) : reply.raw).result?.structuredContent;
    assert.ok(result);
    if (error) assert.equal(result.code, error);
    else assert.equal(result.status, 'completed', action + ': ' + (result.code ?? ''));
    return result.data;
  }
  const status = await browser('status');
  assert.ok(status.fileActions.includes('dedicated-headless-single-tab'));
  let launch;
  try {
    const channel = process.env.DESKBEACON_BROWSER_E2E_CHANNEL ?? 'msedge';
    launch = await browser('launch', { channel, mode: 'headless' });
    const session = { sessionId: launch.sessionId };
    const target = { ...session, tabId: launch.tabs[0].tabId };
    const url = `http://127.0.0.1:${fixture.address().port}/`;
    const navigation = await browser('navigate', { ...target, action: 'goto', url });
    const page = { ...session, tabId: navigation.tabs.find(tab => tab.url === url).tabId };
    const before = await browser('snapshot', page);
    const ref = /Choose synthetic file[^\n]*\[ref=(br-[a-f0-9-]+)\]/.exec(before.text)?.[1];
    assert.ok(ref, 'Snapshot should contain the file input ref');
    const upload = await browser('files', { ...page, action: 'upload', path: localPath, ref });
    assert.equal(upload.sha256, digest);
    await browser('wait', { ...page, condition: 'text', text: 'Fixture upload received' });
    assert.deepEqual(observedUpload, synthetic);
    const after = await browser('snapshot', page);
    const downloadRef = /Download synthetic file[^\n]*\[ref=(br-[a-f0-9-]+)\]/.exec(after.text)?.[1];
    assert.ok(downloadRef);
    await browser('interact', { ...page, action: 'click', ref: downloadRef });
    let download;
    for (let i = 0; i < 18 && !download; i++) {
      const list = await browser('files', { ...page, action: 'list_downloads' });
      download = list.downloads.find(item => item.filename === 'synthetic-download.txt');
      if (!download) await delay(125);
    }
    assert.ok(outboundRequests > 0, 'Browser must request the synthetic download');
    assert.ok(download, 'Provider must produce a finished local download');
    assert.equal(download.sizeBytes, downloaded.length);
    await browser('files', { ...page, action: 'list_downloads' },
      { invoke: secondAgent, error: 'BROWSER_SESSION_NOT_FOUND' });
    const sink = join(scratch, 'explicit-download.bin');
    const saved = await browser('files', { ...page, action: 'save_download', downloadId: download.downloadId,
      targetPath: sink, sha256: downloadDigest });
    assert.equal(saved.sha256, downloadDigest);
    assert.deepEqual(await readFile(sink), downloaded);
    console.log('PASS ' + channel + ' file chooser, actual HTTP upload, finished download, explicit verified save and OAuth isolation');
  } finally {
    if (launch) await browser('close', { sessionId: launch.sessionId });
    const closed = once(fixture, 'close');
    fixture.close();
    fixture.closeAllConnections();
    await closed;
  }
}
