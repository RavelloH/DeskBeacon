import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rmdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const hierarchy = '/sys/fs/cgroup';

export function linuxBrowserCgroup() {
  if (process.platform !== 'linux' || !process.getuid?.()) return undefined;
  try {
    const member = /^0::(\/[^\r\n]+)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
    if (!member) return undefined;
    const base = realpathSync(resolve(hierarchy, '.' + member));
    const prefix = relative(hierarchy, base);
    if (!prefix || isAbsolute(prefix) || /^\.\.(?:\/|$)/.test(prefix)) return undefined;
    accessSync(base, constants.W_OK);
    accessSync(join(base, 'cgroup.procs'), constants.W_OK);
    return base;
  } catch {
    return undefined;
  }
}

export async function createLinuxBrowserGroup(command: string, args: string[]) {
  const base = linuxBrowserCgroup();
  if (!base) throw Error('BROWSER_LINUX_CONTAINMENT_UNAVAILABLE');
  const group = await mkdtemp(join(base, 'deskbeacon-browser-'));
  const kill = join(group, 'cgroup.kill');
  try {
    accessSync(kill, constants.W_OK);
  } catch (error) {
    await rmdir(group).catch(() => {});
    throw error;
  }
  return {
    command: '/bin/sh',
    args: ['-c', 'scope=$1; shift; printf "%s\n" "$$" >"$scope" || exit 125; exec "$@"',
      'deskbeacon-browser', join(group, 'cgroup.procs'), command, ...args],
    async close() {
      if (await realpath(group) !== group) throw Error('BROWSER_LINUX_CONTAINMENT_CHANGED');
      await writeFile(kill, '1');
      for (let attempt = 0; attempt < 40; attempt++) {
        const state = await readFile(join(group, 'cgroup.events'), 'utf8');
        if (/^populated 0$/m.test(state)) {
          await rmdir(group);
          return;
        }
        await delay(50);
      }
      throw Error('BROWSER_LINUX_CONTAINMENT_NOT_EMPTY');
    },
  };
}
