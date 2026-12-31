import { spawn } from 'node:child_process';
import { resolveWindowsJobBinary, stopTree, windowsJobArgs } from '../process.js';

const safeRetry = { disposition: { delivery: 'not_delivered', retry: 'safe' } };
const uncertainDelivery = { disposition: { delivery: 'delivered_unverified', retry: 'unsafe' } };

export function nativeError(code: string, message: string, partialResult?: unknown): Error {
  return Object.assign(new Error(code + ': ' + message.slice(0, 1200)), {
    code, ...(partialResult === undefined ? {} : { partialResult }),
  });
}

export function desktopInterrupted(timedOut: boolean, started: boolean): Error {
  const reason = timedOut ? 'Desktop deadline expired' : 'Desktop operation cancelled';
  return nativeError(timedOut ? 'DESKTOP_TIMEOUT' : 'DESKTOP_CANCELLED',
    reason + (started ? '; action delivery may be unknown' : ' before delivery'),
    started ? uncertainDelivery : safeRetry);
}

// A long Windows argv can fit CreateProcessW but exceed its limit when the
// Job helper's JSON is Base64-encoded. Pass that argv through the Job's stdin.
const launchFromStdin = `
  const { readFileSync } = require('node:fs');
  const { spawn } = require('node:child_process');
  const { file, args } = JSON.parse(readFileSync(0, 'utf8'));
  const child = spawn(file, args, {
    windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.on('error', error => {
    console.error(error.message);
    process.exitCode = 125;
  });
  child.on('close', code => { process.exitCode = code ?? 125; });
`;

export async function runDesktopProcess(
  file: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal,
  outputLimit: number, keepChildren = false,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const aborted = (started: boolean) => desktopInterrupted(signal.reason?.name === 'TimeoutError', started);
  if (signal.aborted) throw aborted(false);
  const managed = !keepChildren;
  const jobManaged = managed && process.platform === 'win32';
  const groupManaged = managed && process.platform !== 'win32';
  const executable = jobManaged ? resolveWindowsJobBinary() : file;
  let invocation = jobManaged ? windowsJobArgs(file, args) : args;
  let stdin: string | undefined;
  if (jobManaged && invocation[0]!.length + executable.length + 4 > 32_767) {
    stdin = JSON.stringify({ file, args });
    invocation = windowsJobArgs(process.execPath, ['--input-type=commonjs', '-e', launchFromStdin]);
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, invocation, {
        env, windowsHide: true, detached: groupManaged,
        stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      return reject(nativeError('DESKTOP_EXECUTION_FAILED', (error as Error).message, safeRetry));
    }
    let bytes = 0;
    let failure: Error | undefined;
    const out: Buffer[] = [], err: Buffer[] = [];
    const cleanup = () => {
      if (managed) void stopTree(child, jobManaged);
      else child.kill('SIGKILL');
    };
    const interrupt = () => {
      failure ??= aborted(Boolean(child.pid));
      cleanup();
    };
    const accumulate = (stream: Buffer[], chunk: Buffer) => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > outputLimit) {
        failure = nativeError('DESKTOP_OUTPUT_LIMIT', 'Native output exceeded response limit', uncertainDelivery);
        cleanup();
      } else stream.push(chunk);
    };
    child.stdout!.on('data', (chunk: Buffer) => accumulate(out, chunk));
    child.stderr!.on('data', (chunk: Buffer) => accumulate(err, chunk));
    child.on('error', error => {
      failure ??= nativeError('DESKTOP_EXECUTION_FAILED', error.message, child.pid ? uncertainDelivery : safeRetry);
    });
    // A POSIX descendant may retain stdout/stderr after the CLI exits.
    if (groupManaged) child.once('exit', cleanup);
    child.once('close', exitCode => {
      signal.removeEventListener('abort', interrupt);
      if (failure) reject(failure);
      else resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), exitCode });
    });
    signal.addEventListener('abort', interrupt, { once: true });
    if (stdin !== undefined) {
      child.stdin!.on('error', () => { /* Provider can exit before reading the request. */ });
      child.stdin!.end(stdin);
    }
  });
}
