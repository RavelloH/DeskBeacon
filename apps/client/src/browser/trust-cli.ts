import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { removeBrowserTrust, saveBrowserTrust, trustTarget } from './trust.js';

async function readToken() {
  const terminal = process.stdin.isTTY === true;
  const quiet = new Writable({ write(_chunk, _encoding, done) { done(); } });
  if (terminal) process.stderr.write('Paste the Playwright extension token. Input is hidden.\n');
  const reader = createInterface({ input: process.stdin, output: quiet, terminal, historySize: 0 });
  reader.on('SIGINT', () => reader.close());
  try {
    for await (const line of reader) return line.trim().replace(/^PLAYWRIGHT_MCP_EXTENSION_TOKEN=/, '');
  } finally { reader.close(); }
  throw Error('BROWSER_TRUST_TOKEN_INVALID: No token was provided');
}

export async function runBrowserTrustCli(args: string[]) {
  const [group, action, subject, channel = 'msedge', profileDirectory = 'Default'] = args;
  if (group !== 'trust' || (action !== 'set' && action !== 'revoke') || args.length > 5)
    throw Error('Usage: deskbeacon browser trust <set|revoke> <trustSubject> [msedge|chrome] [profileDirectory]');
  if (process.platform !== 'win32') throw Error('BROWSER_TRUST_UNAVAILABLE: Trusted extension attachment requires Windows');
  const target = trustTarget(subject, channel, profileDirectory);
  if (action === 'revoke') {
    return await removeBrowserTrust(target) ? 'Local browser trust revoked.' : 'No local browser trust was configured.';
  }
  await saveBrowserTrust(target, await readToken());
  return 'Local browser trust saved for this Agent and profile.';
}
