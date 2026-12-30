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

function findRef(response) {
  const refs = [...new Set(JSON.stringify(response.data).match(/@s[a-zA-Z0-9]+:e\d+/g) ?? [])];
  assert.equal(refs.length, 1, 'Expected one exact fixture reference');
  return refs[0];
}

function delivery(response) {
  return {
    outcome: response.isError ? 'error' : 'ok',
    code: response.code ?? null,
    message: response.isError ? response.message : undefined,
    disposition: response.data?.data?.disposition ?? response.data?.disposition ?? null,
  };
}

async function waitForFixtureExit(pid) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await sleep(100);
  }
  throw Error('Desktop fixture process did not exit after background_stop');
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
  let fixturePid;
  try {
    const { pid, title, windowId, secondaryWindowId, screens } = await readState(path);
    fixturePid = pid;
    assert.match(title, /^DeskBeacon QA [a-f0-9]{32}$/);
    assert.match(windowId, /^w-\d+$/);
    assert.notEqual(windowId, secondaryWindowId);
    assert.ok(screens >= 1);
    await call('desktop_wait', { condition: 'window', windowTitle: title, timeoutMs: 3000 });
    const snapshot = await call('desktop_snapshot', { windowId, includeBounds: true });
    assert.equal(snapshot.data.ok, true);
    const found = await call('desktop_find', { windowId, name: 'Fixture editor', exact: true, limit: 2 });
    const refId = findRef(found);
    await call('desktop_get', { refId, property: 'value' });
    const text = 'DeskBeacon 测试 / Unicode & input';
    const delivered = await call('desktop_input', { refId, action: 'set_value', text }, { recordError: true });
    await call('desktop_get', { refId, property: 'value' });
    const state = await readState(path);
    assert.equal(state.secondaryEditor, 'secondary sentinel', 'Second window must remain untouched');
    assert.equal(state.checked, false);
    const focus = await call('desktop_window', { action: 'focus', windowId, interactionMode: 'headed' }, { recordError: true });
    const focused = (await readState(path)).ownsForeground;
    await call('screen_capture', { target: 'window', windowId, maxWidth: 480, maxHeight: 320 }, {
      verify(result) {
        assert.equal(result.content.filter(item => item.type === 'image').length, 1);
        assert.equal('base64' in result.structuredContent.data, false);
      },
    });
    const button = await call('desktop_find', { windowId, name: 'Open fixture file', exact: true, limit: 2 });
    const click = await call('desktop_click', { refId: findRef(button), timeoutMs: 4500 }, { recordError: true });
    const dialog = await readState(path);
    return {
      screens,
      secondaryWindowUnchanged: dialog.secondaryEditor === 'secondary sentinel',
      setValue: { ...delivery(delivered), applicationTextMatched: state.editor === text },
      focus: { ...delivery(focus), applicationHadFocus: focused },
      dialog: { ...delivery(click), applicationOpenedDialog: dialog.dialogOpened },
    };
  } finally {
    await call('background_stop', { backgroundTaskId, graceMs: 100 });
    // The task reports stop before the Windows Job has necessarily released every handle.
    if (fixturePid) await waitForFixtureExit(fixturePid);
  }
}
