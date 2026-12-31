import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { parse as parseDisposition } from 'content-disposition';
import { directory, eventually, form, start } from './helpers.js';

test('화면 리소스 외의 파일은 공개하지 않고 모든 파일 작업에 팀 인증을 요구한다', async t => {
  const { dir, request, login, team, cookie } = await start(t);
  await writeFile(join(dir, 'team.txt'), 'private');
  for (const path of ['/', '/logo.svg', '/style.css', '/client.js']) {
    const res = await request(path);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.ok((await res.text()).length);
  }
  for (const path of ['/team.txt', '/server.js', '/.env', '/.file-sharing-tmp/.owner']) {
    assert.equal((await team(path)).status, 404);
  }
  assert.deepEqual(await (await request('/api/session')).json(), { authenticated: false });
  assert.deepEqual(await (await team('/api/session')).json(), { authenticated: true });
  assert.equal((await login('wrong')).status, 401);
  for (const [method, path] of [['GET', ''], ['GET', '/team.txt'], ['HEAD', '/team.txt'], ['POST', '']]) {
    const res = await request('/api/files' + path, { method });
    assert.equal(res.status, 401);
    assert.doesNotMatch(await res.text(), /team\.txt|private/);
  }
  const signIn = await login();
  const setCookie = signIn.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\/api/i);
  assert.notEqual(setCookie.split(';')[0], cookie);

  const res = await team('/api/files', {
    method: 'POST', headers: { origin: 'https://other.invalid' }, body: form('a', 'a'),
  });
  assert.equal(res.status, 403);
  assert.equal((await team('/api/session', { method: 'DELETE' })).status, 204);
  assert.equal((await team('/api/files')).status, 401);
});

test('기존 파일, 직접 변경한 이름과 수정 시각, 삭제를 다음 요청에 반영한다', async t => {
  const root = await directory(t);
  const previous = join(root, '회의록.pdf');
  await writeFile(previous, '내용');
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'sub', 'inside.txt'), 'private');
  const { team } = await start(t, {}, root);
  const before = await stat(previous);
  const response = await team('/api/files?shared-dir=..');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    files: [{ name: '회의록.pdf', size: before.size, mtime: before.mtime.toISOString() }],
    maxUploadBytes: 1024 ** 3,
  });
  assert.equal(await (await team('/api/files/회의록.pdf')).text(), '내용');
  await rename(previous, join(root, '회의록 최종.pdf'));
  assert.equal((await team('/api/files/회의록.pdf')).status, 404);
  assert.equal((await (await team('/api/files')).json()).files[0].name, '회의록 최종.pdf');
  await unlink(join(root, '회의록 최종.pdf'));
  assert.equal((await team('/api/files/회의록 최종.pdf')).status, 404);
  assert.deepEqual((await (await team('/api/files')).json()).files, []);
});

test('쿠키가 남아 있어도 12시간이 지나면 서버에서 세션을 만료시킨다', async t => {
  const { team } = await start(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 12 * 60 * 60 * 1000);
  assert.equal((await team('/api/files')).status, 401);
  assert.deepEqual(await (await team('/api/session')).json(), { authenticated: false });
});

test('다른 팀 세션에서 긴 한글 이름과 바이너리, 빈 파일을 그대로 받는다', async t => {
  const { dir, upload, request, session } = await start(t);
  const cookie = await session();
  const name = '2026 #100% + (최종) ' + '한글'.repeat(23) + ' 🐋.bin';
  const data = randomBytes(1024 * 1024 + 7);
  for (const [filename, bytes] of [[name, data], ['empty', Buffer.alloc(0)]]) {
    const uploaded = await upload(filename, bytes);
    assert.equal(uploaded.status, 201);
    assert.deepEqual(await uploaded.json(), { name: filename });
    assert.deepEqual(await readFile(join(dir, filename)), bytes);
    const path = '/api/files/' + encodeURIComponent(filename);
    for (const method of ['HEAD', 'GET']) {
      const response = await request(path, { method, headers: { cookie } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-length'), String(bytes.length));
      assert.equal(response.headers.get('content-type'), 'application/octet-stream');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      const disposition = parseDisposition(response.headers.get('content-disposition'));
      assert.equal(disposition.type, 'attachment');
      assert.equal(disposition.parameters.filename, filename);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), method === 'GET' ? bytes : Buffer.alloc(0));
    }
  }
});

test('기존 파일과 동시에 올리는 동일 파일명은 덮어쓰지 않는다', async t => {
  const { dir, upload } = await start(t);
  await writeFile(join(dir, 'original'), 'before');
  assert.equal((await upload('original', 'after')).status, 409);
  assert.equal(await readFile(join(dir, 'original'), 'utf8'), 'before');

  const data = Array.from({ length: 8 }, (_, id) => Buffer.alloc(128 * 1024, id));
  const results = await Promise.all(data.map(async bytes => (await upload('same.bin', bytes)).status));
  assert.equal(results.filter(code => code === 201).length, 1);
  assert.equal(results.filter(code => code === 409).length, 7);
  assert.deepEqual(await readFile(join(dir, 'same.bin')), data[results.indexOf(201)]);
  assert.deepEqual(await readdir(join(dir, '.file-sharing-tmp')), ['.owner']);
});

test('파일 크기 경계와 잘못된 multipart 요청을 검사한 뒤에만 공개한다', async t => {
  const { dir, team, upload } = await start(t, { MAX_UPLOAD_BYTES: '5' });
  assert.equal((await upload('ok', '12345')).status, 201);
  assert.equal((await upload('large', '123456')).status, 413);
  const second = form('first', 'abc');
  second.append('file', new Blob(['2']), 'second');
  const extra = form('first', 'abc');
  extra.append('shared-dir', 'sub');
  const field = new FormData();
  field.append('path', '../private');
  const wrong = new FormData();
  wrong.append('other', new Blob(['x']), 'wrong');
  for (const body of [second, extra, field, wrong, new FormData()]) {
    assert.equal((await team('/api/files', { method: 'POST', body })).status, 400);
  }
  assert.equal((await team('/api/files', { method: 'POST', body: 'plain' })).status, 415);
  const malformed = await team('/api/files', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=cut' },
    body: '--cut\r\nContent-Disposition: form-data; name="file"; filename="cut.txt"\r\n\r\nabc',
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual((await readdir(dir)).sort(), ['.file-sharing-tmp', 'ok']);
  assert.deepEqual(await readdir(join(dir, '.file-sharing-tmp')), ['.owner']);
});

test('Windows 예약 이름과 경로, 임시 파일 및 하위 폴더 접근을 차단한다', async t => {
  const { dir, team, upload } = await start(t);
  await mkdir(join(dir, 'sub'));
  await writeFile(join(dir, 'sub', 'secret'), 'private');
  for (const name of ['../private', '..\\private', 'sub/secret', 'sub\\secret', '/root',
    'C:\\자료.txt', 'C:foo', 'file:other', 'CON', 'aux.txt', 'lpt¹.pdf', 'file.', 'end ',
    'prn .txt', 'a*b', 'x?y', '.FILE-SHARING-TMP', '.file-sharing-tmp/.owner']) {
    const uploaded = await upload(name, 'x');
    assert.equal(uploaded.status, 400, name);
    const download = await team('/api/files/' + encodeURIComponent(name));
    assert.ok([400, 404].includes(download.status), name);
  }
  assert.equal((await team('/api/files/sub')).status, 404);
  assert.equal((await team('/api/files/sub/secret')).status, 404);
  assert.deepEqual((await readdir(dir)).sort(), ['.file-sharing-tmp', 'sub']);
  assert.equal(await readFile(join(dir, 'sub', 'secret'), 'utf8'), 'private');
});

test('전송 중에는 목록과 다운로드에 노출하지 않고 클라이언트 연결 해제 시 정리한다', async t => {
  const { dir, url, cookie, team } = await start(t);
  const temp = join(dir, '.file-sharing-tmp');
  const req = httpRequest(url + '/api/files', {
    method: 'POST', headers: { cookie, 'content-type': 'multipart/form-data; boundary=partial' },
  });
  req.on('error', error => assert.equal(error.code, 'ECONNRESET'));
  req.write('--partial\r\nContent-Disposition: form-data; name="file"; filename="part.bin"\r\n\r\n');
  req.write(Buffer.alloc(256 * 1024));
  try {
    await eventually(async () => (await readdir(temp)).length > 1);
    const partial = (await readdir(temp)).find(name => name.endsWith('.part'));
    assert.ok(partial);
    assert.deepEqual((await (await team('/api/files')).json()).files, []);
    assert.equal((await team('/api/files/part.bin')).status, 404);
    assert.equal((await team('/api/files/' + partial)).status, 404);
  } finally {
    req.destroy();
  }
  await eventually(async () => (await readdir(temp)).length === 1);
  assert.deepEqual(await readdir(dir), ['.file-sharing-tmp']);
});

test('저장 장치의 쓰기 오류를 507로 알리고 실패한 임시 파일을 남기지 않는다', async t => {
  const { dir, upload } = await start(t);
  const temp = join(dir, '.file-sharing-tmp');
  const handle = await open(join(temp, '.owner'));
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  t.mock.method(prototype, 'createWriteStream', () => new Writable({
    write(_chunk, _encoding, done) {
      done(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    },
  }));
  const response = await upload('full.txt', 'data');
  assert.equal(response.status, 507);
  assert.match((await response.json()).message, /저장 공간/);
  assert.deepEqual(await readdir(temp), ['.owner']);
  assert.deepEqual(await readdir(dir), ['.file-sharing-tmp']);
});
