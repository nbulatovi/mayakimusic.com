import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const AUTH_FILE = process.env.STUDIO_ADMIN_FILE ||
  path.join(os.homedir(), '.local', 'state', 'mayaki-studio', 'admin', 'access.json');
const PIN_FORMAT = /^[0-9]{5}$/;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const tokenHash = (token) => createHash('sha256').update(token).digest('hex');

function save(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), `.access-${randomBytes(8).toString('hex')}`);
  try {
    fs.writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function configurePin(pin, file = AUTH_FILE) {
  if (typeof pin !== 'string' || !PIN_FORMAT.test(pin)) throw new Error('Enter exactly five digits.');
  const salt = randomBytes(16).toString('hex');
  const pinHash = scryptSync(pin, salt, 32).toString('hex');
  save(file, { salt, pinHash, sessions: {} });
}

export class AdminAuth {
  constructor(file = AUTH_FILE) {
    this.file = file;
    this.failures = [];
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (/^[0-9a-f]{32}$/.test(data.salt) && /^[0-9a-f]{64}$/.test(data.pinHash) &&
          data.sessions && typeof data.sessions === 'object') this.data = data;
    } catch {
      // The server can stay online while setup is incomplete. Admin endpoints stay locked.
    }
  }

  get configured() { return Boolean(this.data); }

  login(pin, ip, now = Date.now()) {
    if (!this.configured) return { status: 503, error: 'The Admin PIN has not been set up.' };

    this.failures = this.failures.filter((attempt) => attempt.at > now - ATTEMPT_WINDOW_MS);
    const addressFailures = this.failures.filter((attempt) => attempt.ip === ip);
    const oldest = addressFailures.length >= 5 ? addressFailures[0]
      : this.failures.length >= 25 ? this.failures[0] : null;
    if (oldest) {
      return {
        status: 429,
        error: 'Too many PIN attempts. Try again in a few minutes.',
        retryAfter: Math.ceil((oldest.at + ATTEMPT_WINDOW_MS - now) / 1000),
      };
    }

    if (typeof pin !== 'string' || !PIN_FORMAT.test(pin) ||
        !timingSafeEqual(scryptSync(pin, this.data.salt, 32), Buffer.from(this.data.pinHash, 'hex'))) {
      this.failures.push({ at: now, ip });
      return { status: 401, error: 'That PIN is incorrect.' };
    }
    this.failures = this.failures.filter((attempt) => attempt.ip !== ip);
    const token = randomBytes(32).toString('base64url');
    const sessions = Object.fromEntries(Object.entries(this.data.sessions)
      .filter(([, expires]) => expires > now).sort((a, b) => b[1] - a[1]).slice(0, 31));
    sessions[tokenHash(token)] = now + SESSION_SECONDS * 1000;
    this.updateSessions(sessions);
    return { status: 200, token, maxAge: SESSION_SECONDS };
  }

  updateSessions(sessions) {
    const next = { ...this.data, sessions };
    save(this.file, next);
    this.data = next;
  }

  valid(token, now = Date.now()) {
    return typeof token === 'string' && TOKEN_FORMAT.test(token) &&
      this.data?.sessions[tokenHash(token)] > now;
  }

  logout(token) {
    if (!this.valid(token)) return;
    const sessions = { ...this.data.sessions };
    delete sessions[tokenHash(token)];
    this.updateSessions(sessions);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    configurePin(fs.readFileSync(0, 'utf8').trim());
    console.log('Admin PIN configured. Restart Mayaki Studio to load it.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
