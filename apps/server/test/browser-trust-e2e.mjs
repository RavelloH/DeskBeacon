import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { localSecret, solveCap } from './cap-e2e-helper.mjs';

const extension = 'mmlmfjhmonkocbjadbfplnigmagldckm';
const requireClient = createRequire(new URL('../../client/package.json', import.meta.url));

async function controlTrust(action, subject, token = '') {
  const { saveBrowserTrust, removeBrowserTrust, trustTarget } = await import('../../client/dist/browser/trust.js');
  const target = trustTarget(subject, 'msedge', 'Default');
  return action === 'set' ? saveBrowserTrust(target, token) : removeBrowserTrust(target);
}

async function scan(dir, token) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await scan(path, token);
    else if (entry.isFile() && (await lstat(path)).size <= 32 * 1024 ** 2)
      assert.ok(!(await readFile(path)).includes(token), 'Runtime state must not persist the plaintext extension token');
  }
}

async function revokeFixtureGrant(base, fixtureClient) {
  const auth = await fetch(base + '/manage/token', {
    method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ secret: localSecret(), capToken: await solveCap(base) }),
  });
  assert.equal(auth.status, 200);
  const { token } = await auth.json();
  const headers = { origin: base, authorization: 'Bearer ' + token };
  const response = await fetch(base + '/manage/api/grants?role=agent', { headers });
  assert.equal(response.status, 200);
  const grant = (await response.json()).items.find(item => item.clientId === fixtureClient);
  assert.ok(grant);
  const revoke = await fetch(base + '/manage/api/grants/' + encodeURIComponent(grant.id), { method: 'DELETE', headers });
  assert.equal(revoke.status, 200);
}

export async function runBrowserTrustE2e({ base, request, secondAgent, secondClientId, deviceId, restart }) {
  const profile = process.env.DESKBEACON_BROWSER_USER_DATA_DIR;
  assert.match(profile ?? '', /[\\/]m5[\\/]b1-dedicated-extension-setup-02[\\/]synthetic-edge-profile$/i);
  assert.equal(basename(profile), 'synthetic-edge-profile');
  assert.equal(JSON.parse(await readFile(join(dirname(profile), 'installed.json'), 'utf8')).profile, profile);
  assert.match(process.env.DESKBEACON_DATA_DIR ?? '', /[\\/]m8[\\/]fixture-[A-Za-z0-9]+[\\/]device$/);
  const requireProvider = createRequire(requireClient.resolve('@playwright/mcp/package.json'));
  const context = await requireProvider('playwright-core').chromium.launchPersistentContext(profile, {
    channel: 'msedge', headless: false, ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--disable-sync', '--disable-background-networking'],
  });
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://fixture.local').pathname;
    if (path === '/seed') res.setHeader('Set-Cookie', 'deskbeacon_trust_fixture=retained; HttpOnly; Path=/');
    const login = req.headers.cookie?.includes('deskbeacon_trust_fixture=retained') ? 'Synthetic session retained' : 'Synthetic session new';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>M8 Trusted Browser ' + path + '</title><p>' + login + '</p>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let id = 6000;
  let token;
  const subjects = [];
  const counts = [];
  const attach = { channel: 'msedge', profileDirectory: 'Default', approval: 'trusted' };
  async function call(actor, action, args = {}, expectedError) {
    const reply = await actor('tools/call', { name: 'browser', arguments: { action, deviceId, args } }, ++id);
    assert.equal(reply.status, 200);
    if (token) assert.ok(!reply.raw.includes(token), 'MCP responses must never contain the extension token');
    const line = reply.raw.split(/\r?\n/).find(row => row.startsWith('data: '));
    const result = JSON.parse(line ? line.slice(6) : reply.raw).result?.structuredContent;
    assert.ok(result, 'Expected structured browser tool result');
    if (expectedError) assert.equal(result.code, expectedError);
    else assert.equal(result.status, 'completed', action + ' ' + (result.code ?? ''));
    return result.data;
  }
  async function connected(actor) {
    const start = performance.now();
    const session = await call(actor, 'attach', attach);
    counts.push(Math.round(performance.now() - start));
    assert.equal(session.approval, 'trusted');
    assert.deepEqual(session.tabs.map(tab => tab.url), ['about:blank']);
    const prompts = context.pages().filter(page => page.url().startsWith('chrome-extension://' + extension + '/connect.html'));
    for (const page of prompts)
      assert.equal(await page.getByRole('button', { name: 'Allow', exact: true }).count().catch(() => 0), 0);
    return { sessionId: session.sessionId, tabId: session.tabs[0].tabId };
  }
  async function navigate(actor, page, path) {
    const result = await call(actor, 'navigate', { ...page, action: 'goto', url: origin + path });
    const current = result.tabs.find(tab => tab.current);
    assert.equal(current.url, origin + path);
    const selected = { ...page, tabId: current.tabId };
    assert.match((await call(actor, 'snapshot', selected)).text, /Synthetic session retained/);
    return selected;
  }
  try {
    const first = context.pages()[0] ?? await context.newPage();
    await first.goto(origin + '/seed');
    await first.goto(origin + '/owner-original');
    const second = await context.newPage();
    await second.goto(origin + '/owner-second');
    const manage = await context.newPage();
    try {
      await manage.goto('chrome-extension://' + extension + '/manage.html');
      const label = await manage.locator('.auth-token-code').textContent({ timeout: 10000 });
      token = label?.trim().match(/^PLAYWRIGHT_MCP_EXTENSION_TOKEN=([A-Za-z0-9_-]{16,256})$/)?.[1];
      assert.ok(token, 'The official extension in the synthetic profile must issue a token');
    } finally { await manage.close(); }

    const alpha = (await call(request, 'status')).trustSubject;
    const beta = (await call(secondAgent, 'status')).trustSubject;
    assert.match(alpha, /^[a-f0-9]{64}$/);
    assert.match(beta, /^[a-f0-9]{64}$/);
    assert.notEqual(alpha, beta);
    subjects.push(alpha, beta);
    await call(request, 'attach', attach, 'BROWSER_TRUST_NOT_CONFIGURED');
    await controlTrust('set', alpha, token);
    await call(secondAgent, 'attach', attach, 'BROWSER_TRUST_NOT_CONFIGURED');
    await call(request, 'attach', { ...attach, profileDirectory: 'Profile 1' }, 'BROWSER_TRUST_NOT_CONFIGURED');
    const alphaTab = await navigate(request, await connected(request), '/alpha-agent');
    await call(secondAgent, 'tabs', { sessionId: alphaTab.sessionId, action: 'list' }, 'BROWSER_SESSION_NOT_FOUND');
    await controlTrust('set', beta, token);
    const betaTab = await navigate(secondAgent, await connected(secondAgent), '/beta-agent');
    const alphaTabs = await call(request, 'tabs', { sessionId: alphaTab.sessionId, action: 'list' });
    assert.deepEqual(alphaTabs.tabs.map(tab => tab.url), [origin + '/alpha-agent']);
    await call(request, 'detach', { sessionId: alphaTab.sessionId });
    assert.match((await call(secondAgent, 'snapshot', betaTab)).text, /Synthetic session retained/);
    await call(secondAgent, 'detach', { sessionId: betaTab.sessionId });
    await restart();
    const resumed = await navigate(request, await connected(request), '/alpha-reconnect');
    const liveBeta = await navigate(secondAgent, await connected(secondAgent), '/beta-reconnect');
    await Promise.all([
      call(request, 'wait', { ...resumed, condition: 'delay', milliseconds: 15000 }, 'BROWSER_CANCELLED'),
      delay(700).then(() => controlTrust('revoke', alpha)),
    ]);
    for (let i = 0; i < 25; i++) {
      if (!(await call(request, 'sessions')).sessions.length) break;
      await delay(100);
    }
    await call(request, 'tabs', { sessionId: resumed.sessionId, action: 'list' }, 'BROWSER_SESSION_NOT_FOUND');
    await call(request, 'attach', attach, 'BROWSER_TRUST_NOT_CONFIGURED');
    assert.match((await call(secondAgent, 'snapshot', liveBeta)).text, /Synthetic session retained/);
    await revokeFixtureGrant(base, secondClientId);
    const denied = await secondAgent('tools/call', { name: 'browser',
      arguments: { action: 'attach', deviceId, args: attach } }, ++id);
    assert.ok([401,403].includes(denied.status));
    assert.equal(await first.title(), 'M8 Trusted Browser /owner-original');
    assert.equal(await second.title(), 'M8 Trusted Browser /owner-second');
    await scan(process.env.DESKBEACON_DATA_DIR, token);
    console.log('PASS real Edge trusted reconnections, retained synthetic login, OAuth/profile isolation, local and OAuth revocation, and retained original tabs',
      JSON.stringify({ attempts: counts.length, attachMs: counts }));
  } finally {
    await Promise.allSettled(subjects.map(subject => controlTrust('revoke', subject)));
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await context.close();
  }
}
