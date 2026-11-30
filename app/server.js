import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isIP } from 'node:net';
import { analyze } from './treasury.js';

const deriveKey = promisify(scrypt);
const sessionLifetime = 24 * 60 * 60;
const maxBody = 768 * 1024;
const maxAccounts = 100;
const maxScenarios = 25;
const maxFeedback = 50;
const staticFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};
const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
};

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function reply(response, status, body, headers = {}) {
  response.writeHead(status, {
    ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8', ...headers,
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new RequestError(415, 'Verstuur de gegevens als JSON.');
  }
  if (Number(request.headers['content-length']) > maxBody) {
    request.resume();
    throw new RequestError(413, 'Het verzoek is te groot.');
  }
  const parts = [];
  let size = 0;
  // Keep the stream open so oversized chunked requests can receive a 413.
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > maxBody) {
      request.resume();
      throw new RequestError(413, 'Het verzoek is te groot.');
    }
    parts.push(part);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new RequestError(400, 'Ongeldige JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'Verwacht een JSON-object.');
  }
  return body;
}

function credentials(body, registration) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = body.password;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new RequestError(400, 'Vul een geldig e-mailadres in.');
  }
  if (typeof password !== 'string' || password.length > 128 || password.length < (registration ? 12 : 1)) {
    throw new RequestError(400, registration ? 'Gebruik een wachtwoord van 12 tot 128 tekens.' : 'Vul je wachtwoord in.');
  }
  return { email, password };
}

const inputKeys = ['startDate', 'horizonDays', 'openingCash', 'buffer'];
const investmentKeys = ['annualYieldPct', 'annualFeePct', 'fixedFee', 'redemptionLagDays'];
const pick = (value, keys) => Object.fromEntries(keys.map(key => [key, value?.[key]]));

function analysis(input) {
  try {
    return analyze(input);
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError || error.name === 'ValidationError') {
      throw new RequestError(400, error.message);
    }
    throw error;
  }
}

function scenarioData(body) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100) throw new RequestError(400, 'Geef je scenario een naam van maximaal 100 tekens.');
  analysis(body.input);
  const input = {
    ...pick(body.input, inputKeys),
    cashflows: body.input.cashflows.map(flow => {
      if (flow.description !== undefined && (typeof flow.description !== 'string' || flow.description.length > 180)) {
        throw new RequestError(400, 'Gebruik maximaal 180 tekens per omschrijving.');
      }
      return pick(flow, ['date', 'amount', 'description']);
    }),
    bank: pick(body.input.bank, investmentKeys),
    tokenized: pick(body.input.tokenized, investmentKeys),
  };
  return { name, input };
}

function toScenario(row) {
  return { id: row.id, name: row.name, input: JSON.parse(row.input), updatedAt: row.updated_at };
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function createApp({ databasePath, origin, registrationOpen = false, trustProxy = false }) {
  const siteOrigin = new URL(origin).origin;
  const secure = siteOrigin.startsWith('https:');
  const cookieName = secure ? '__Host-ophir_session' : 'ophir_session';
  const cookie = (value, age) =>
    `${cookieName}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  const assets = new Map(Object.entries(staticFiles).map(([url, [file, type]]) => [
    url, { content: readFileSync(new URL(`../public/${file}`, import.meta.url)), type },
  ]));

  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, password_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS scenarios (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, input TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scenarios_user ON scenarios(user_id, updated_at);
    CREATE TABLE IF NOT EXISTS feedback (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS feedback_user ON feedback(user_id);
  `);
  const sql = statement => database.prepare(statement);
  const attempts = new Map();
  const dummySalt = randomBytes(16).toString('hex');
  const dummyHash = randomBytes(64);
  let activeHashes = 0;

  function clientIp(request) {
    const forwarded = trustProxy ? request.headers['cf-connecting-ip'] : undefined;
    return typeof forwarded === 'string' && isIP(forwarded) ? forwarded : request.socket.remoteAddress;
  }

  function rateLimit(group, identity, max) {
    const key = `${group}:${identity ?? 'local'}`;
    const now = Date.now();
    if (attempts.size >= 4096 && !attempts.has(key)) throw new RequestError(429, 'Probeer het later opnieuw.');
    const entry = attempts.get(key) ?? { start: now, count: 0 };
    if (now - entry.start >= 60_000) {
      entry.start = now;
      entry.count = 0;
    }
    if (++entry.count > max) throw new RequestError(429, 'Te veel verzoeken. Probeer het binnen een minuut opnieuw.');
    attempts.set(key, entry);
  }

  async function passwordHash(password, salt) {
    if (activeHashes >= 4) throw new RequestError(429, 'Probeer het zo meteen opnieuw.');
    activeHashes++;
    try {
      return await deriveKey(password, Buffer.from(salt, 'hex'), 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    } finally {
      activeHashes--;
    }
  }

  function session(request) {
    const match = request.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${cookieName}=([0-9a-f]{64})(?=;|$)`));
    if (!match) return null;
    return sql(`
      SELECT sessions.token, users.id, users.email FROM sessions
      JOIN users ON users.id = sessions.user_id WHERE sessions.token = ? AND sessions.expires_at > ?
    `).get(tokenHash(match[1]), Date.now()) ?? null;
  }

  function startSession(request, response, user) {
    const token = randomBytes(32).toString('hex');
    sql('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    const previous = session(request);
    if (previous) sql('DELETE FROM sessions WHERE token = ?').run(previous.token);
    sql('INSERT INTO sessions VALUES (?, ?, ?)').run(tokenHash(token), user.id, Date.now() + sessionLifetime * 1000);
    reply(response, 200, { user: { email: user.email } }, { 'Set-Cookie': cookie(token, sessionLifetime) });
  }

  async function route(request, response) {
    const path = new URL(request.url, siteOrigin).pathname;
    const method = request.method;
    if (path === '/healthz' && method === 'GET') {
      database.prepare('SELECT count(*) FROM users').get();
      return reply(response, 200, { status: 'ok' });
    }

    const asset = assets.get(path);
    if (asset && (method === 'GET' || method === 'HEAD')) {
      response.writeHead(200, { ...securityHeaders, 'Content-Type': asset.type, 'Content-Length': asset.content.length });
      return response.end(method === 'HEAD' ? undefined : asset.content);
    }
    if (!path.startsWith('/treasury/v1/')) throw new RequestError(404, 'Pagina niet gevonden.');
    if (method !== 'GET' && request.headers.origin !== siteOrigin) {
      throw new RequestError(403, 'Dit verzoek komt van een onbekende oorsprong.');
    }

    const user = session(request);
    if (path === '/treasury/v1/session' && method === 'GET') {
      return reply(response, 200, { user: user ? { email: user.email } : null, registrationOpen });
    }
    if (path === '/treasury/v1/analyze' && method === 'POST') {
      rateLimit('analyze', clientIp(request), 120);
      return reply(response, 200, analysis(await readJson(request)));
    }
    if (path === '/treasury/v1/register' && method === 'POST') {
      if (!registrationOpen) throw new RequestError(403, 'Registratie is gesloten.');
      rateLimit('register', clientIp(request), 6);
      const { email, password } = credentials(await readJson(request), true);
      const salt = randomBytes(16).toString('hex');
      const hash = await passwordHash(password, salt);
      if (sql('SELECT count(*) AS total FROM users').get().total >= maxAccounts) {
        throw new RequestError(503, 'De pilot heeft zijn maximumaantal accounts bereikt.');
      }
      const id = randomUUID();
      const result = sql('INSERT OR IGNORE INTO users VALUES (?, ?, ?, ?)').run(id, email, salt, hash.toString('hex'));
      if (result.changes === 0) throw new RequestError(409, 'Dit account kon niet worden aangemaakt. Probeer in te loggen.');
      return startSession(request, response, { id, email });
    }
    if (path === '/treasury/v1/login' && method === 'POST') {
      rateLimit('login', clientIp(request), 12);
      const { email, password } = credentials(await readJson(request), false);
      rateLimit('login-account', email, 8);
      const account = sql('SELECT * FROM users WHERE email = ?').get(email);
      const hash = await passwordHash(password, account?.salt ?? dummySalt);
      if (!timingSafeEqual(hash, account ? Buffer.from(account.password_hash, 'hex') : dummyHash) || !account) {
        throw new RequestError(401, 'Ongeldige inloggegevens.');
      }
      return startSession(request, response, account);
    }
    if (path === '/treasury/v1/logout' && method === 'POST') {
      if (user) sql('DELETE FROM sessions WHERE token = ?').run(user.token);
      request.resume();
      return reply(response, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
    }
    if (!user) throw new RequestError(401, 'Log eerst in.');
    if (path === '/treasury/v1/account' && method === 'DELETE') {
      request.resume();
      sql('DELETE FROM users WHERE id = ?').run(user.id);
      return reply(response, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
    }
    if (path === '/treasury/v1/feedback' && method === 'POST') {
      const { message } = await readJson(request);
      if (typeof message !== 'string' || !message.trim() || message.length > 2000) {
        throw new RequestError(400, 'Gebruik 1 tot 2.000 tekens voor je feedback.');
      }
      if (sql('SELECT count(*) AS total FROM feedback WHERE user_id = ?').get(user.id).total >= maxFeedback) {
        throw new RequestError(409, 'Je hebt het maximumaantal feedbackberichten bereikt.');
      }
      sql('INSERT INTO feedback VALUES (?, ?, ?, ?)').run(randomUUID(), user.id, message.trim(), new Date().toISOString());
      return reply(response, 201, { ok: true });
    }
    if (path === '/treasury/v1/scenarios' && method === 'GET') {
      const scenarios = sql('SELECT * FROM scenarios WHERE user_id = ? ORDER BY updated_at DESC, id').all(user.id).map(toScenario);
      return reply(response, 200, { scenarios });
    }
    if (path === '/treasury/v1/scenarios' && method === 'POST') {
      const scenario = { id: randomUUID(), ...scenarioData(await readJson(request)), updatedAt: new Date().toISOString() };
      if (sql('SELECT count(*) AS total FROM scenarios WHERE user_id = ?').get(user.id).total >= maxScenarios) {
        throw new RequestError(409, 'Je hebt het maximumaantal scenario’s bereikt.');
      }
      sql('INSERT INTO scenarios VALUES (?, ?, ?, ?, ?)').run(scenario.id, user.id, scenario.name, JSON.stringify(scenario.input), scenario.updatedAt);
      return reply(response, 201, { scenario });
    }
    const id = path.match(/^\/treasury\/v1\/scenarios\/([0-9a-f-]{36})$/)?.[1];
    if (id && method === 'PUT') {
      const scenario = { id, ...scenarioData(await readJson(request)), updatedAt: new Date().toISOString() };
      const result = sql('UPDATE scenarios SET name = ?, input = ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .run(scenario.name, JSON.stringify(scenario.input), scenario.updatedAt, id, user.id);
      if (!result.changes) throw new RequestError(404, 'Scenario niet gevonden.');
      return reply(response, 200, { scenario });
    }
    if (id && method === 'DELETE') {
      request.resume();
      const result = sql('DELETE FROM scenarios WHERE id = ? AND user_id = ?').run(id, user.id);
      if (!result.changes) throw new RequestError(404, 'Scenario niet gevonden.');
      return reply(response, 200, { ok: true });
    }
    throw new RequestError(404, 'Pagina niet gevonden.');
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    route(request, response).catch(error => {
      if (response.destroyed) return;
      if (error instanceof RequestError) return reply(response, error.status, { error: error.message });
      console.error('Ophir request failed', error.code ?? error.name);
      return reply(response, 500, { error: 'Er ging iets mis. Probeer opnieuw.' });
    });
  });
  const clean = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of attempts) if (now - entry.start >= 60_000) attempts.delete(key);
    sql('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  }, 60_000);
  clean.unref();

  async function close() {
    clearInterval(clean);
    await new Promise(resolve => server.close(resolve));
    database.close();
  }
  return { server, close };
}
