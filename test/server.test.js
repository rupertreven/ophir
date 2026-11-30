import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../app/server.js';

const origin = 'https://ophir.example.test';
const firstUser = { email: 'cfo@example.test', password: 'test-password-one' };
const secondUser = { email: 'finance@example.test', password: 'test-password-two' };
const input = {
  startDate: '2026-11-30',
  horizonDays: 90,
  openingCash: 25_000_000,
  buffer: 8_000_000,
  cashflows: [{ date: '2026-12-01', amount: -7_000_000, description: 'Voorbeeldbetaling' }],
  bank: { annualYieldPct: 2.5, annualFeePct: 0.05, fixedFee: 1000, redemptionLagDays: 0 },
  tokenized: { annualYieldPct: 2.7, annualFeePct: 0.2, fixedFee: 1500, redemptionLagDays: 2 }
};

async function start(t, options = {}) {
  const { server, close } = createApp({
    databasePath: ':memory:', origin, registrationOpen: true, ...options
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = `http://127.0.0.1:${server.address().port}`;
  let closing;
  const stop = () => closing ??= close();
  t.after(stop);
  function request(path, { method = 'GET', data, cookie, requestOrigin = origin } = {}) {
    const headers = {};
    if (method !== 'GET' && requestOrigin) headers.origin = requestOrigin;
    if (data !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    return fetch(address + path, { method, headers, body: JSON.stringify(data) });
  }
  return { request, stop };
}

function sessionCookie(response) {
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /^__Host-ophir_session=[0-9a-f]{64};/);
  assert.match(cookie, /; Path=\/;/);
  assert.match(cookie, /; HttpOnly;/);
  assert.match(cookie, /; SameSite=Lax;/);
  assert.match(cookie, /; Secure$/);
  return cookie.split(';')[0];
}

async function register(request, user) {
  const response = await request('/treasury/v1/register', { method: 'POST', data: user });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { user: { email: user.email.trim().toLowerCase() } });
  return sessionCookie(response);
}

test('serves the application and health endpoint without a session', async t => {
  const { request } = await start(t);
  let response = await request('/healthz');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
  response = await request('/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await response.text(), /Ophir/i);
  response = await request('/treasury/v1/session');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { user: null, registrationOpen: true });
});

test('requires first-party origin on mutations and permits stateless anonymous analysis', async t => {
  const { request } = await start(t);
  for (const requestOrigin of [null, 'https://other.example.test']) {
    const response = await request('/treasury/v1/analyze', { method: 'POST', data: input, requestOrigin });
    assert.equal(response.status, 403);
  }
  let response = await request('/treasury/v1/analyze', { method: 'POST', data: input });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.deployableCash, 10_000_000);
  assert.equal(result.difference, 732.88);

  response = await request('/treasury/v1/analyze', { method: 'POST', data: { ...input, buffer: -10 } });
  assert.equal(response.status, 400);
  response = await request('/treasury/v1/scenarios');
  assert.equal(response.status, 401);
});

test('registers, verifies credentials, rotates authentication and logs out', async t => {
  const { request } = await start(t);
  const cookie = await register(request, { ...firstUser, email: ' CFO@Example.Test ' });
  let response = await request('/treasury/v1/register', { method: 'POST', data: firstUser });
  assert.equal(response.status, 409);
  response = await request('/treasury/v1/login', {
    method: 'POST', data: { ...firstUser, password: 'incorrect-password' }
  });
  assert.equal(response.status, 401);
  response = await request('/treasury/v1/session', { cookie });
  assert.deepEqual(await response.json(), { user: { email: firstUser.email }, registrationOpen: true });

  response = await request('/treasury/v1/login', { method: 'POST', data: firstUser, cookie });
  assert.equal(response.status, 200);
  const refreshedCookie = sessionCookie(response);
  assert.notEqual(refreshedCookie, cookie);
  response = await request('/treasury/v1/session', { cookie });
  assert.equal((await response.json()).user, null);

  response = await request('/treasury/v1/logout', { method: 'POST', data: {}, cookie: refreshedCookie });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /Max-Age=0/);
  response = await request('/treasury/v1/session', { cookie: refreshedCookie });
  assert.equal((await response.json()).user, null);
});

test('honors closed registration', async t => {
  const { request } = await start(t, { registrationOpen: false });
  const response = await request('/treasury/v1/session');
  assert.deepEqual(await response.json(), { user: null, registrationOpen: false });
  assert.equal((await request('/treasury/v1/register', { method: 'POST', data: firstUser })).status, 403);
});

test('persists scenario edits, isolates accounts, and supports deletion', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ophir-test-'));
  const databasePath = join(directory, 'ophir.sqlite');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { request, stop } = await start(t, { databasePath });
  const first = await register(request, firstUser);
  const second = await register(request, secondUser);
  let response = await request('/treasury/v1/scenarios', {
    method: 'POST', cookie: first, data: { name: ' Eerste scenario ', input: { ...input, extra: true } }
  });
  assert.equal(response.status, 201);
  const { scenario } = await response.json();
  assert.equal(scenario.name, 'Eerste scenario');
  assert.deepEqual(scenario.input, input);
  const path = '/treasury/v1/scenarios/' + scenario.id;
  const data = { name: 'Aangepast scenario', input };

  response = await request('/treasury/v1/scenarios', { cookie: second });
  assert.deepEqual(await response.json(), { scenarios: [] });
  assert.equal((await request(path, { method: 'PUT', cookie: second, data })).status, 404);
  assert.equal((await request(path, { method: 'DELETE', cookie: second })).status, 404);
  assert.equal((await request(path, { method: 'PUT', cookie: first, data, requestOrigin: null })).status, 403);
  response = await request(path, { method: 'PUT', cookie: first, data });
  assert.equal(response.status, 200);
  const updated = (await response.json()).scenario;
  assert.equal(updated.name, data.name);

  await stop();
  const { request: restarted } = await start(t, { databasePath });
  response = await restarted('/treasury/v1/scenarios', { cookie: first });
  assert.deepEqual(await response.json(), { scenarios: [updated] });
  response = await restarted(path, { method: 'DELETE', cookie: first });
  assert.equal(response.status, 200);
  response = await restarted('/treasury/v1/scenarios', { cookie: first });
  assert.deepEqual(await response.json(), { scenarios: [] });
});

test('accepts pilot feedback and removes account data when the account is deleted', async t => {
  const { request } = await start(t);
  const cookie = await register(request, firstUser);
  const data = { message: 'Er staat sneller een besluit klaar.' };
  assert.equal((await request('/treasury/v1/feedback', { method: 'POST', data })).status, 401);
  assert.equal((await request('/treasury/v1/feedback', { method: 'POST', data: { message: '' }, cookie })).status, 400);
  assert.equal((await request('/treasury/v1/feedback', { method: 'POST', data, cookie })).status, 201);
  assert.equal((await request('/treasury/v1/scenarios', { method: 'POST', data: { name: 'Test', input }, cookie })).status, 201);
  assert.equal((await request('/treasury/v1/account', { method: 'DELETE', cookie })).status, 200);
  assert.equal((await request('/treasury/v1/scenarios', { cookie })).status, 401);
  assert.equal((await request('/treasury/v1/login', { method: 'POST', data: firstUser })).status, 401);
  const freshCookie = await register(request, firstUser);
  assert.deepEqual(await (await request('/treasury/v1/scenarios', { cookie: freshCookie })).json(), { scenarios: [] });
});
