import assert from 'node:assert/strict';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function runBatchV2E2e({ request, deviceId, scratch }) {
  let id = 5000;
  const exchange = async (name, action, args) => {
    const params = { name, arguments: { deviceId, action, args } };
    const response = await request('tools/call', params, ++id);
    assert.equal(response.status, 200);
    const line = response.raw.split(/\r?\n/).find(row => row.startsWith('data: '));
    const result = JSON.parse(line ? line.slice(6) : response.raw).result?.structuredContent;
    assert.ok(result && !result.isError, result?.code ?? 'No MCP result');
    return { result, input: params, bytes: Buffer.byteLength(JSON.stringify([params, result])) };
  };
  const relative = join(scratch, 'synthetic.txt');
  await writeFile(relative, 'EXPECTED-RESULT\n'.repeat(1400));
  const baselineStat = await exchange('fs', 'stat', { paths: [relative], hash: true });
  const found = baselineStat.result.data.entries[0];
  const baselineRead = await exchange('fs', 'read', { path: found.path, maxLines: 1000 });
  const run = await exchange('batch', 'run', {
    description: 'Read and summarize a verified synthetic file',
    version: 2,
    stages: [
      { calls: [{ id: 'stat', tool: 'fs', action: 'stat', args: { paths: [relative], hash: true },
        select: [{ name: 'sha256', path: ['data', 'entries', 0, 'sha256'] }] }] },
      { calls: [{ id: 'read', tool: 'fs', action: 'read', args: { maxLines: 1000 },
        bindings: [{ field: 'path', type: 'string', from: { callId: 'stat', path: ['data', 'entries', 0, 'path'] } }],
        when: { from: { callId: 'stat', path: ['data', 'entries', 0, 'kind'] }, equals: 'file' },
        select: [{ name: 'readBytes', path: ['data', 'readBytes'] }] }] },
    ],
  });
  assert.equal(run.result.completed, 2);
  assert.equal(run.result.stages[0].results[0].result.selected.sha256, found.sha256);
  assert.equal(run.result.stages[1].results[0].result.selected.readBytes, baselineRead.result.data.readBytes);
  const baselineBytes = baselineStat.bytes + baselineRead.bytes;
  assert.ok(run.bytes < baselineBytes);
  console.log('PASS Batch V2 typed reference and projection', JSON.stringify({
    baselineCalls: 2, batchCalls: 1, baselineBytes, batchBytes: run.bytes,
  }));
  if (process.env.DESKBEACON_BATCH_EVIDENCE) {
    await writeFile(process.env.DESKBEACON_BATCH_EVIDENCE, JSON.stringify({
      baseline: [[baselineStat.input, baselineStat.result], [baselineRead.input, baselineRead.result]],
      batch: [run.input, run.result],
    }));
  }
  const sentinel = join(scratch, 'must-not-exist.txt');
  const stopped = await exchange('batch', 'run', {
    description: 'Verify the batch deadline stops a managed process',
    version: 2, timeoutMs: 350,
    stages: [
      { calls: [{ id: 'brief', tool: 'exec', action: 'foreground', args: {
        description: 'Synthetic deadline fixture',
        command: { mode: 'program', program: process.execPath, args: ['-e',
          'setTimeout(()=>require("node:fs").writeFileSync(process.argv[1],"late"),1200)', sentinel] },
      } }] },
      { calls: [{ id: 'late', tool: 'fs', action: 'read', args: { path: relative } }] },
    ],
  });
  assert.equal(stopped.result.timedOut, true);
  assert.equal(stopped.result.stoppedEarly, true);
  assert.equal(stopped.result.stages.length, 1);
  await delay(1300);
  await assert.rejects(stat(sentinel), { code: 'ENOENT' });
  console.log('PASS Batch V2 deadline kills a real managed program and stops subsequent steps');
}
