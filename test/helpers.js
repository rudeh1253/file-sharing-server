import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../app/app.js';
import { readConfig } from '../app/config.js';

export async function directory(t) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), '팀 자료 테스트 '));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

export function config(dir, settings = {}) {
  return readConfig(['--shared-dir', dir], {
    TEAM_KEY: randomBytes(32).toString('base64url'),
    ...settings,
  });
}

export async function start(t, settings = {}, dir) {
  const options = config(dir ?? await directory(t), settings);
  const app = await buildApp(options);
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const request = (path, options = {}) => fetch(url + path, {
    signal: AbortSignal.timeout(10000),
    ...options,
    headers: { connection: 'close', ...options.headers },
  });
  const login = (key = options.teamKey) => request('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key }),
  });
  const session = async () => {
    const response = await login();
    assert.equal(response.status, 204);
    return response.headers.get('set-cookie').split(';')[0];
  };
  const cookie = await session();
  const team = (path, options = {}) => request(path, {
    ...options, headers: { cookie, ...options.headers },
  });
  const upload = (name, data) => team('/api/files', { method: 'POST', body: form(name, data) });
  return { dir: options.sharedDir, url, cookie, request, login, session, team, upload, app };
}

export function form(name, data) {
  const body = new FormData();
  body.append('file', new Blob([data]), name);
  return body;
}

export async function eventually(predicate) {
  const deadline = Date.now() + 5000;
  do {
    if (await predicate()) return;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail('기대 상태에 도달하지 못했습니다.');
}
