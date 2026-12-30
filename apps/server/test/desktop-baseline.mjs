import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function readState(path, predicate = () => true) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const state = JSON.parse(await readFile(path, 'utf8'));
      if (predicate(state)) return state;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await sleep(100);
  }
  throw Error('Desktop fixture did not reach the expected state');
}

export async function runDesktopBaseline(call, scratch) {
  assert.equal(process.platform, 'win32', 'Desktop fixture requires Windows');
  await call('desktop_status');
  const path = join(scratch, 'desktop-state.json');
  const fixture = fileURLToPath(new URL('./desktop-baseline-fixture.ps1', import.meta.url));
  const started = await call('exec_background', {
    description: 'Start the isolated Windows desktop fixture',
    command: {
      mode: 'program', program: 'powershell.exe', cwd: scratch,
      args: ['-NoProfile', '-STA', '-File', fixture, '-ScratchDirectory', scratch],
    },
  });
  const { backgroundTaskId } = started.data;
  try {
    const { title, windowId, secondaryWindowId, screens } = await readState(path);
    assert.match(title, /^DeskBeacon QA [a-f0-9]{32}$/);
    assert.match(windowId, /^w-\d+$/);
    assert.notEqual(windowId, secondaryWindowId);
    assert.ok(screens >= 1);
    await call('desktop_wait', { condition: 'window', windowTitle: title, timeoutMs: 3000 });
    const snapshot = await call('desktop_snapshot', { windowId, includeBounds: true });
    assert.equal(snapshot.data.ok, true);
    const found = await call('desktop_find', { windowId, name: 'Fixture editor', exact: true, limit: 2 });
    const matches = [...new Set(JSON.stringify(found.data).match(/@s[a-zA-Z0-9]+:e\d+/g) ?? [])];
    assert.equal(matches.length, 1, 'Expected one exact editor reference');
    const [refId] = matches;
    await call('desktop_get', { refId, property: 'value' });
    const text = 'DeskBeacon 测试 / Unicode & input';
    const delivered = await call('desktop_input', { refId, action: 'set_value', text });
    const state = await readState(path, value => value.editor === text);
    assert.equal(state.secondaryEditor, 'secondary sentinel', 'Second window must remain untouched');
    assert.equal(state.checked, false);
    await call('screen_capture', { target: 'window', windowId, maxWidth: 480, maxHeight: 320 }, result => {
      assert.equal(result.content.filter(item => item.type === 'image').length, 1);
      assert.equal('base64' in result.structuredContent.data, false);
    });
    return {
      screens,
      changedOnlyFixture: true,
      desktopDisposition: delivered.data.disposition ?? delivered.data.data?.disposition ?? null,
    };
  } finally {
    await call('background_stop', { backgroundTaskId, graceMs: 100 });
  }
}
