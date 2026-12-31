import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, rename, rmdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { dataDir } from '../config-store.js';

const run = promisify(execFile);
let windowsState: string | undefined;

async function existingDirectory(path: string): Promise<boolean> {
  const stats = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stats) return false;
  if (!stats.isDirectory() || stats.isSymbolicLink() || relative(path, await realpath(path)) !== '') {
    throw new Error('Invalid DeskBeacon desktop state directory');
  }
  return true;
}

export async function ensurePrivateWindowsDirectory(name: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  await mkdir(dataDir, { recursive: true });
  const directory = await realpath(dataDir);
  const target = join(directory, name);
  if (await existingDirectory(target)) return target;

  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const options = { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024, signal };
  const identity = await run(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options);
  const sid = /\bS-1-(?:\d+-)+\d+\b/i.exec(identity.stdout)?.[0];
  if (!sid) throw new Error('Windows runtime identity was unavailable');

  // Install a private DACL on newly-created state before the native driver writes any data.
  const staging = await mkdtemp(join(directory, name + '-'));
  try {
    if (!await existingDirectory(staging)) throw new Error('Windows desktop state staging directory was unavailable');
    await run(join(system32, 'icacls.exe'), [staging, '/inheritance:r', '/grant:r',
      `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], options);
    signal.throwIfAborted();
    try {
      await rename(staging, target);
    } catch (error) {
      if (!await existingDirectory(target)) throw error;
    }
    return target;
  } finally {
    await rmdir(staging).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

export async function desktopProviderEnvironment(signal: AbortSignal): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== 'win32' || process.env.AGENT_DESKTOP_HOME !== undefined) return process.env;
  windowsState ??= await ensurePrivateWindowsDirectory('desktop-native', signal);
  return { ...process.env, AGENT_DESKTOP_HOME: windowsState };
}
