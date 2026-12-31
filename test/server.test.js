import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildApp } from '../app/app.js';
import { parseSharedDir, readConfig } from '../app/config.js';
import { FileStorageService } from '../app/file-storage-service.js';
import { config, directory, eventually, start } from './helpers.js';

const entry = fileURLToPath(new URL('../app/server.js', import.meta.url));

test('공유 경로는 인자 하나로만 받고 Windows 로컬 드라이브 절대 경로를 구분한다', () => {
  for (const args of [[], ['--shared-dir'], ['--shared-dir', ''], ['--shared-dir', ' '],
    ['--shared-dir', 'relative'], ['D:\\'], ['--shared-dir', 'D:\\', '--shared-dir', 'C:\\']]) {
    assert.throws(() => parseSharedDir(args, 'win32'), /--shared-dir/);
  }
  for (const path of ['D:폴더', '\\폴더', '/folder', '\\\\server\\share', '\\\\?\\D:\\', '\\\\.\\D:\\']) {
    assert.throws(() => parseSharedDir(['--shared-dir', path], 'win32'), /절대 경로/);
  }
  for (const path of ['D:\\팀 자료\\공유', 'C:/shared/', 'f:\\']) {
    assert.equal(parseSharedDir(['--shared-dir', path], 'win32'), path);
  }
});

test('인증, 포트, 용량 및 TLS 설정 오류가 있으면 시작하지 않는다', async t => {
  const dir = await directory(t);
  assert.throws(() => readConfig(['--shared-dir', dir], {}), /TEAM_KEY/);
  assert.throws(() => config(dir, { TEAM_KEY: 'short' }), /TEAM_KEY/);
  assert.throws(() => config(dir, { PORT: '65536' }), /PORT/);
  for (const value of ['0', '-2', '5.2', '10mb', '', '9999999999999999999999']) {
    assert.throws(() => config(dir, { MAX_UPLOAD_BYTES: value }), /MAX_UPLOAD_BYTES/);
  }
  assert.throws(() => config(dir, { TLS_KEY_FILE: 'key' }), /TLS_CERT_FILE/);
  const privateFile = join(dir, 'private.pem');
  await writeFile(privateFile, 'secret');
  await assert.rejects(buildApp(config(dir, {
    TLS_KEY_FILE: privateFile, TLS_CERT_FILE: privateFile,
  })), /공유 폴더 밖/);
  await assert.rejects(buildApp(config(fileURLToPath(new URL('../app', import.meta.url)))), /분리/);
  assert.deepEqual(await readdir(dir), ['private.pem']);
});

test('실행 인자가 없거나 유효하지 않으면 로그를 남기고 대체 폴더를 만들지 않는다', async t => {
  const dir = await directory(t);
  const file = join(dir, 'file.txt');
  await writeFile(file, 'text');
  const env = { ...process.env, SHARED_DIR: dir, TEAM_KEY: config(dir).teamKey };
  for (const [args, pattern] of [
    [[], /--shared-dir/],
    [['--shared-dir', ''], /--shared-dir/],
    [['--shared-dir', 'folder'], /절대 경로/],
    [['--shared-dir', join(dir, 'missing')], /ENOENT/],
    [['--shared-dir', file], /일반 폴더/],
  ]) {
    const result = spawnSync(process.execPath, [entry, ...args], {
      env, cwd: dir, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, pattern);
    assert.ok(!result.stderr.includes(env.TEAM_KEY));
  }
  assert.deepEqual(await readdir(dir), ['file.txt']);
});

test('공유 경로를 바꿔 재시작하면 새 폴더만 보이고 이전 파일과 세션은 분리된다', async t => {
  const first = await start(t);
  assert.equal((await first.upload('old.txt', 'original')).status, 201);
  await first.app.close();
  const next = await start(t);
  assert.equal((await next.request('/api/files', { headers: { cookie: first.cookie } })).status, 401);
  assert.equal((await next.team('/api/files/old.txt')).status, 404);
  assert.deepEqual((await (await next.team('/api/files')).json()).files, []);
  await next.upload('new.txt', 'new');
  assert.equal(await readFile(join(next.dir, 'new.txt'), 'utf8'), 'new');
  assert.equal(await readFile(join(first.dir, 'old.txt'), 'utf8'), 'original');
});

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  return port;
}

test('공백과 한글이 포함된 CLI 경로로 실행하고 비정상 종료 후 서버 임시 파일만 정리한다', async t => {
  const base = await directory(t);
  const root = join(base, '팀 자료', '공유');
  const temp = join(root, '.file-sharing-tmp');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, '기존 파일.txt'), 'original');
  const port = await freePort();
  const key = config(root).teamKey;
  const url = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [entry, '--shared-dir', root], {
    cwd: base, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', TEAM_KEY: key },
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const exited = once(child, 'exit');
  try {
    await eventually(() => output.includes(url) || child.exitCode !== null);
    assert.equal(child.exitCode, null, output);
    const login = await fetch(url + '/api/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const response = await fetch(url + '/api/files/기존 파일.txt', { headers: { cookie } });
    assert.equal(await response.text(), 'original');
    const req = request(url + '/api/files', {
      method: 'POST', headers: { cookie, 'content-type': 'multipart/form-data; boundary=unfinished' },
    });
    req.on('error', error => assert.equal(error.code, 'ECONNRESET'));
    req.write('--unfinished\r\nContent-Disposition: form-data; name="file"; filename="interrupted"\r\n\r\n');
    req.write(Buffer.alloc(128 * 1024));
    await eventually(async () => (await readdir(temp)).length === 2);
    await FileStorageService.create(root);
    assert.equal((await readdir(temp)).length, 2, '실행 중인 프로세스의 파일 보존');
    await writeFile(join(temp, 'manual.part'), 'keep');
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  assert.ok(!output.includes(key));
  assert.ok(!output.includes(encodeURIComponent('기존 파일.txt')));
  assert.equal((await readdir(temp)).length, 3);
  const storage = await FileStorageService.create(root);
  assert.deepEqual((await storage.list()).map(file => file.name), ['기존 파일.txt']);
  assert.deepEqual((await readdir(temp)).sort(), ['.owner', 'manual.part']);
  assert.equal(await readFile(join(temp, 'manual.part'), 'utf8'), 'keep');
});
