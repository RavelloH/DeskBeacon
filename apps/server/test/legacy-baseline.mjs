import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { realpath, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { legacyToolMap } from './legacy-tool-map.mjs';

function decode(raw) {
  const data = raw.split(/\r?\n/).find(line => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : raw);
}

export async function captureLegacyBaseline({ request, deviceId, directory, gui }) {
  const evidence = await realpath(directory);
  const scratch = await mkdtemp(join(evidence, 'fixture-'));
  const events = [];
  const workflows = [];
  let id = 1000;
  let workflow;
  const call = async (name, args = {}, { verify, recordError = false } = {}) => {
    const start = performance.now();
    const event = { workflow, name, retry: false };
    events.push(event);
    try {
      const answer = await request('tools/call', {
        name,
        arguments: name === 'device_list' ? args : { deviceId, ...args },
      }, ++id);
      event.httpStatus = answer.status;
      event.responseBytes = Buffer.byteLength(answer.raw);
      const { error, result } = decode(answer.raw);
      const structured = result?.structuredContent;
      event.error = structured?.code ?? error?.code ?? (result?.isError ? 'MCP_TOOL_ERROR' : null);
      assert.equal(answer.status, 200, name);
      assert.ok(result && (!event.error || recordError), name + ': ' + event.error);
      verify?.(result);
      return structured;
    } catch (failure) {
      event.error ??= failure.code ?? failure.name;
      throw failure;
    } finally {
      event.elapsedMs = Number((performance.now() - start).toFixed(2));
    }
  };

  async function run(label, steps) {
    workflow = label;
    try {
      const details = await steps();
      workflows.push({ label, outcome: 'pass', ...(details && { details }) });
    } catch (error) {
      workflows.push({ label, outcome: 'fail', error: error.message.split('\n')[0] });
    }
  }

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' }).end('DeskBeacon fixture');
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const initialize = await request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'DeskBeacon legacy baseline', version: '1.0.0' },
    }, ++id);
    assert.equal(initialize.status, 200);
    const negotiated = decode(initialize.raw).result;
    assert.ok(negotiated?.serverInfo);
    const catalog = await request('tools/list', {}, ++id);
    assert.equal(catalog.status, 200);
    const { tools, nextCursor } = decode(catalog.raw).result;
    assert.equal(nextCursor, undefined, 'Expected one complete baseline page');
    const serialized = JSON.stringify(tools);
    const toolMap = legacyToolMap(tools);
    await writeFile(join(evidence, 'tools-list.wire'), catalog.raw, { flag: 'wx' });
    await writeFile(join(evidence, 'tools-list.json'), serialized, { flag: 'wx' });
    await writeFile(join(evidence, 'tool-map.json'), JSON.stringify(toolMap, null, 2), { flag: 'wx' });

    const file = join(scratch, 'fixture-中文.txt');
    const zip = join(scratch, 'fixture.zip');
    const original = 'DeskBeacon baseline\n';
    await run('device discovery', async () => {
      assert.ok((await call('device_list')).devices.some(row => row.deviceId === deviceId && row.state === 'online'));
      assert.equal((await call('device_info')).data.deviceId, deviceId);
    });
    await run('write, search, edit and archive', async () => {
      await call('fs_write', { path: file, mode: 'create', content: original });
      const stat = await call('fs_stat', { paths: [file], hash: true });
      const hash = createHash('sha256').update(original).digest('hex');
      assert.equal(stat.data.entries[0].sha256, hash);
      await call('fs_edit', { path: file, mode: 'replace', oldText: 'baseline', newText: 'edited', expectedHash: hash });
      assert.equal((await call('fs_read', { path: file })).data.content, 'DeskBeacon edited\n');
      assert.equal((await call('fs_find', { path: scratch, pattern: '*.txt' })).data.paths.length, 1);
      assert.equal((await call('fs_grep', { path: scratch, pattern: 'DeskBeacon', literal: true })).data.matches.length, 1);
      await call('fs_archive', { action: 'create', description: 'Create fixture archive', sourcePaths: [file], outputPath: zip, format: 'zip' });
      await call('fs_archive', { action: 'list', archivePath: zip });
      const targetDirectory = join(scratch, 'extracted');
      await call('fs_archive', { action: 'extract', description: 'Extract fixture archive', archivePath: zip, targetDirectory });
      assert.equal(await readFile(join(targetDirectory, 'fixture-中文.txt'), 'utf8'), 'DeskBeacon edited\n');
    });
    await run('foreground and history', async () => {
      const ran = await call('exec_foreground', {
        description: 'Run fixture command', timeoutMs: 10000,
        command: { mode: 'program', program: process.execPath, args: ['-e', 'console.log("baseline")'], cwd: scratch },
      });
      assert.equal(ran.data.exitCode, 0);
      const { operationId } = ran;
      assert.equal((await call('operation_get', { operationId })).status, 'completed');
      assert.ok(JSON.stringify(await call('operation_output', { operationId, stream: 'stdout', maxBytes: 64 })).includes('baseline'));
    });
    await run('background start and stop', async () => {
      const { data } = await call('exec_background', {
        description: 'Start fixture background task',
        command: { mode: 'program', program: process.execPath, args: ['-e', 'setTimeout(() => {}, 15000)'], cwd: scratch },
      });
      const { backgroundTaskId } = data;
      try {
        await call('background_get', { backgroundTaskId });
        await call('background_output', { backgroundTaskId, maxBytes: 64 });
      } finally {
        await call('background_stop', { backgroundTaskId, graceMs: 100 });
      }
    });
    await run('network loopback', async () => {
      const port = server.address().port;
      await call('net_ports', { port });
      await call('net_probe', { mode: 'tcp', host: '127.0.0.1', port });
      const response = await call('http_request', { method: 'GET', url: 'http://127.0.0.1:' + port, maxResponseBytes: 128 });
      assert.ok(JSON.stringify(response.data).includes('DeskBeacon fixture'));
    });
    await run('system observation', async () => {
      await call('system_snapshot', { includeDisks: false, includeNetwork: false });
      await call('system_processes', { pid: process.pid, limit: 1 });
    });
    await run('inline transfer', async () => {
      const targetPath = join(scratch, 'upload.txt');
      const dataBase64 = Buffer.from(original).toString('base64');
      await call('transfer_upload', { description: 'Upload fixture bytes', targetPath, dataBase64 });
      const response = await call('transfer_download', { description: 'Download fixture bytes', sourcePath: targetPath, maxBytes: 128 });
      assert.equal(response.data.dataBase64, dataBase64);
      assert.equal(await readFile(targetPath, 'utf8'), original);
    });
    await run('batch', async () => {
      const input = { description: 'Run a read-only fixture batch', stages: [{ calls: [
        { id: 'info', tool: 'device_info', input: {} },
      ] }] };
      const result = await call('batch', input);
      assert.equal(result.completed, 1);
      assert.equal(result.failed, 0);
      assert.equal(result.stages[0].results[0].result.data.deviceId, deviceId);
    });

    if (process.platform === 'win32') {
      await run('desktop capability probe', async () => {
        const status = await call('desktop_status');
        assert.equal(status.data.ok, true);
        return { accessible: status.data.data?.accessibility?.granted ?? null };
      });
    }

    if (gui) {
      const { runDesktopBaseline } = await import('./desktop-baseline.mjs');
      await run('Windows desktop fixture', () => runDesktopBaseline(call, scratch));
    } else {
      workflows.push({ label: 'Windows desktop fixture', outcome: 'skipped', reason: 'Requires user-supervised GUI session' });
    }

    const report = {
      server: negotiated.serverInfo,
      protocol: negotiated.protocolVersion,
      toolCount: tools.length,
      wireBytes: Buffer.byteLength(catalog.raw),
      catalogBytes: Buffer.byteLength(serialized),
      workflows,
      events,
    };
    await writeFile(join(evidence, 'workflows.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
    console.log(JSON.stringify(report, null, 2));
    assert.ok(!workflows.some(({ outcome }) => outcome === 'fail'), 'See workflows.json for failures');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(scratch, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
}
