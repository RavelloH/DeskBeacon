import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, unwatchFile, watchFile } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { ensurePrivateWindowsDirectory } from '../desktop/native-environment.js';

export type TrustChannel = 'msedge' | 'chrome';
export type TrustTarget = { subject: string; channel: TrustChannel; profileDirectory: string };
type StoredTrust = TrustTarget & { profile: string; identity: string; token: string };
const tokenPattern = /^[A-Za-z0-9_-]{16,256}$/;
const profilePattern = /^(Default|Profile [1-9]\d{0,5})$/;
const vault = 'browser-trust';

export function trustSubject(origin: string, deviceId: string, grantId: string) {
  return createHash('sha256').update(JSON.stringify([new URL(origin).origin, deviceId, grantId])).digest('hex');
}

export function trustTarget(subject: unknown, channel: unknown, profileDirectory: unknown): TrustTarget {
  if (typeof subject !== 'string' || !/^[a-f0-9]{64}$/.test(subject) ||
      (channel !== 'msedge' && channel !== 'chrome') ||
      typeof profileDirectory !== 'string' || !profilePattern.test(profileDirectory))
    throw Error('BROWSER_TRUST_TARGET_INVALID: Expected a trust subject, msedge or chrome, and a profile directory name');
  return { subject, channel, profileDirectory };
}

export function defaultBrowserProfileRoot(channel: string) {
  return process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA,
    ...(channel === 'msedge' ? ['Microsoft', 'Edge'] : ['Google', 'Chrome']), 'User Data') : undefined;
}

async function profileIdentity(target: TrustTarget) {
  const root = process.env.DESKBEACON_BROWSER_USER_DATA_DIR || defaultBrowserProfileRoot(target.channel);
  if (!root || !isAbsolute(root)) throw Error('BROWSER_TRUST_PROFILE_INVALID: Browser profile root is unavailable');
  try {
    const canonicalRoot = await realpath(root);
    const profile = join(canonicalRoot, target.profileDirectory);
    const info = await lstat(profile, { bigint: true });
    if (info.isDirectory() && !info.isSymbolicLink() && !relative(profile, await realpath(profile)))
      return { root: canonicalRoot, profile, identity: `${info.dev}:${info.ino}:${info.birthtimeNs}` };
  } catch {
    // Keep filesystem errors and the local profile path out of MCP results.
  }
  throw Error('BROWSER_TRUST_PROFILE_INVALID: The selected profile must be an existing directory');
}

function recordName(target: TrustTarget) {
  const key = createHash('sha256').update(JSON.stringify([target.subject, target.channel, target.profileDirectory])).digest('hex');
  return key + '.dpapi';
}

async function recordPath(target: TrustTarget, signal: AbortSignal) {
  if (process.platform !== 'win32') throw Error('BROWSER_TRUST_UNAVAILABLE: Trusted extension attachment requires Windows');
  const root = await ensurePrivateWindowsDirectory(vault, signal).catch(() => {
    throw Error('BROWSER_TRUST_STORAGE_FAILED: Cannot access the local credential directory');
  });
  return join(root, recordName(target));
}

function protect(input: Buffer, operation: 'Protect' | 'Unprotect', signal: AbortSignal): Promise<Buffer> {
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser',
    '$entropy=[Text.Encoding]::UTF8.GetBytes("DeskBeacon browser trust v1")',
    '$out=[Security.Cryptography.ProtectedData]::' + operation + '($data,$entropy,$scope)',
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('\n');
  const program = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(program, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    let result = '';
    const failure = () => reject(Error('BROWSER_TRUST_STORAGE_FAILED: Windows could not access the protected local credential'));
    child.stdout.setEncoding('ascii').on('data', chunk => {
      if (result.length + chunk.length > 16384) {
        child.kill();
        failure();
      } else result += chunk;
    });
    child.once('error', failure);
    child.once('close', code => {
      if (code === 0 && /^[A-Za-z0-9+/]+=*$/.test(result)) resolve(Buffer.from(result, 'base64'));
      else failure();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input.toString('base64'));
  });
}

function readSealed(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 8192)
    throw Error('BROWSER_TRUST_STORAGE_FAILED: Invalid protected local credential');
  return readFileSync(path);
}

export async function saveBrowserTrust(target: TrustTarget, token: string) {
  if (!tokenPattern.test(token)) throw Error('BROWSER_TRUST_TOKEN_INVALID: Use the token from the official Playwright extension');
  const signal = AbortSignal.timeout(20000);
  const path = await recordPath(target, signal);
  const { profile, identity } = await profileIdentity(target);
  const payload = Buffer.from(JSON.stringify({ ...target, profile, identity, token }));
  let sealed: Buffer;
  try { sealed = await protect(payload, 'Protect', signal); }
  finally { payload.fill(0); }
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(sealed); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function removeBrowserTrust(target: TrustTarget) {
  const path = await recordPath(target, AbortSignal.timeout(10000));
  return unlink(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw Error('BROWSER_TRUST_STORAGE_FAILED: Cannot remove the protected local credential');
  });
}

export async function loadBrowserTrust(target: TrustTarget, signal: AbortSignal) {
  const path = await recordPath(target, signal);
  let sealed: Buffer;
  try { sealed = readSealed(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw Error('BROWSER_TRUST_NOT_CONFIGURED: Set trust on the device for this Agent and browser profile');
    throw Error('BROWSER_TRUST_STORAGE_FAILED: Cannot read the protected local credential');
  }
  const actual = await profileIdentity(target);
  const payload = await protect(sealed, 'Unprotect', signal);
  let token: string;
  try {
    let saved: StoredTrust;
    try { saved = JSON.parse(payload.toString('utf8')) as StoredTrust; }
    catch { throw Error('BROWSER_TRUST_STORAGE_FAILED: Invalid protected local credential'); }
    if (!saved || saved.subject !== target.subject || saved.channel !== target.channel ||
        saved.profileDirectory !== target.profileDirectory || saved.identity !== actual.identity ||
        saved.profile !== actual.profile || typeof saved.token !== 'string' || !tokenPattern.test(saved.token))
      throw Error('BROWSER_TRUST_PROFILE_INVALID: The local credential belongs to a different profile or Agent');
    token = saved.token;
  } finally { payload.fill(0); }
  const current = () => {
    try { return sealed.equals(readSealed(path)); } catch { return false; }
  };
  const monitor = (changed: () => void) => {
    const listener = () => { if (!current()) changed(); };
    watchFile(path, { interval: 300, persistent: false }, listener);
    listener();
    return () => unwatchFile(path, listener);
  };
  return { token, profileRoot: actual.root, current, monitor };
}
