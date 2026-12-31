import assert from 'node:assert/strict';
import fs, { chmod, mkdir, readdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { FileStorageService } from '../app/file-storage-service.js';
import { TEMP_DIR, validFilename } from '../app/filename.js';
import { directory, start } from './helpers.js';

test('Windows 이름 규칙은 운영체제와 관계없이 동일하게 적용한다', () => {
  for (const name of ['', '.', '..', '..\\file', 'a/b', 'a:b', 'a|b', '<x>', 'a"b', 'x*', '?',
    'b\r', 'x\0', '\x1f', 'COM9.tar.gz', 'lpt²', 'NUL.txt', 'NUL .txt', 'conout$', 'prN', 'X.',
    'a '.repeat(4), '.file-sharing-tmp', '\ud800', 'a'.repeat(256)]) {
    assert.equal(validFilename(name), false, JSON.stringify(name));
  }
  for (const name of ['회의록.pdf', '.gitignore', '만남 #1 + 💡.txt', '100% (최종).xlsx',
    'NUL일정', 'LPT10', 'a..b', 'a'.repeat(255)]) {
    assert.equal(validFilename(name), true, name);
  }
});

test('임시 폴더와 이름이 겹치는 파일, 빈 폴더, 다른 폴더와 잘못된 표식을 건드리지 않는다', async t => {
  for (const variant of ['file', 'empty', 'content', 'marker']) {
    const root = await directory(t);
    const temp = join(root, TEMP_DIR);
    if (variant === 'file') await writeFile(temp, 'original');
    else await mkdir(temp);
    if (variant === 'content') await writeFile(join(temp, 'original.part'), 'keep');
    if (variant === 'marker') await writeFile(join(temp, '.owner'), 'foreign');
    const before = variant === 'file' ? [] : await readdir(temp);
    await assert.rejects(FileStorageService.create(root), /file-sharing-tmp/);
    if (variant === 'file') assert.equal(await readFile(temp, 'utf8'), 'original');
    else assert.deepEqual(await readdir(temp), before);
    if (variant === 'content') assert.equal(await readFile(join(temp, 'original.part'), 'utf8'), 'keep');
    if (variant === 'marker') assert.equal(await readFile(join(temp, '.owner'), 'utf8'), 'foreign');
  }
});

test('공유 폴더 읽기·쓰기 권한이 없으면 시작을 중단한다', {
  skip: process.platform === 'win32' || process.getuid() === 0,
}, async t => {
  const root = await directory(t);
  try {
    for (const mode of [0o500, 0o300, 0o000]) {
      await chmod(root, mode);
      await assert.rejects(FileStorageService.create(root), { code: 'EACCES' });
    }
  } finally {
    await chmod(root, 0o700);
  }
  assert.deepEqual(await readdir(root), []);
});

test('공유와 임시 폴더에 정션 및 부모 심볼릭 링크를 허용하지 않는다', async t => {
  const root = await directory(t);
  const outside = await directory(t);
  await mkdir(join(outside, 'inner'));
  await symlink(outside, join(root, 'shortcut'), 'junction');
  await assert.rejects(FileStorageService.create(join(root, 'shortcut')));
  await assert.rejects(FileStorageService.create(join(root, 'shortcut', 'inner')));
  await symlink(outside, join(root, TEMP_DIR), 'junction');
  await assert.rejects(FileStorageService.create(root));
  assert.deepEqual(await readdir(outside), ['inner']);
  assert.deepEqual(await readdir(join(outside, 'inner')), []);
});

test('외부 파일 심볼릭 링크는 목록과 다운로드에서 제외한다', async t => {
  const { dir, team } = await start(t);
  const outside = join(await directory(t), 'secret');
  await writeFile(outside, 'private');
  try {
    await symlink(outside, join(dir, 'link'));
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') {
      t.skip('Windows 파일 심볼릭 링크 생성 권한 필요');
      return;
    }
    throw error;
  }
  assert.deepEqual((await (await team('/api/files')).json()).files, []);
  assert.equal((await team('/api/files/link')).status, 404);
});

test('시작 후 임시 폴더가 정션으로 바뀌거나 공유 폴더가 교체되면 접근을 거부한다', async t => {
  const parent = await directory(t);
  const root = join(parent, 'shared');
  const outside = join(parent, 'outside');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, 'secret'), 'private');
  const { team, upload } = await start(t, {}, root);

  await rename(join(root, TEMP_DIR), join(root, 'original'));
  await symlink(outside, join(root, TEMP_DIR), 'junction');
  assert.equal((await upload('new', 'x')).status, 503);
  await rename(root, join(parent, 'old'));
  const missing = await team('/api/files');
  assert.equal(missing.status, 503);
  assert.ok(!(await missing.text()).includes(parent));
  await symlink(outside, root, 'junction');
  assert.equal((await team('/api/files')).status, 503);
  assert.equal((await team('/api/files/secret')).status, 503);
  assert.equal((await upload('new', 'x')).status, 503);
  assert.deepEqual(await readdir(outside), ['secret']);
});

test('스트림 오류가 발생하면 작성 중인 파일을 정리하고 다른 임시 파일은 보존한다', async t => {
  const root = await directory(t);
  const storage = await FileStorageService.create(root);
  const temp = join(root, TEMP_DIR);
  await writeFile(join(temp, 'other.part'), 'keep');

  async function* broken() {
    yield Buffer.alloc(8192);
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  }
  await assert.rejects(storage.save('file', broken(), new AbortController().signal), { code: 'ENOSPC' });
  assert.deepEqual(await readdir(root), [TEMP_DIR]);
  assert.deepEqual((await readdir(temp)).sort(), ['.owner', 'other.part']);
});

test('전송 중 원래 임시 파일이 교체되면 다른 파일을 공개하거나 지우지 않는다', async t => {
  const root = await directory(t);
  const storage = await FileStorageService.create(root);
  const temp = join(root, TEMP_DIR);
  async function* replaced() {
    yield Buffer.from('data');
    const name = (await readdir(temp)).find(entry => entry.endsWith('.part'));
    await rename(join(temp, name), join(temp, 'old'));
    await writeFile(join(temp, name), 'other');
  }
  await assert.rejects(storage.save('file', replaced(), new AbortController().signal), /변경/);
  assert.deepEqual(await storage.list(), []);
  const name = (await readdir(temp)).find(entry => entry.endsWith('.part'));
  assert.equal(await readFile(join(temp, name), 'utf8'), 'other');
});

test('메타데이터 조회 수를 제한하고 readdir 이후 사라진 파일만 건너뛴다', async t => {
  const root = await directory(t);
  const storage = await FileStorageService.create(root);
  await Promise.all(Array.from({ length: 100 }, (_, i) => writeFile(join(root, 'a' + i), 'file')));
  await writeFile(join(root, 'z'), 'last');
  const lstat = fs.lstat;
  let active = 0;
  let peak = 0;
  const probe = t.mock.method(fs, 'lstat', async (path, options) => {
    active++;
    peak = Math.max(peak, active);
    try {
      if (path === join(root, 'z')) await rename(path, join(root, 'changed'));
      return await lstat(path, options);
    } finally {
      active--;
    }
  });
  syncBuiltinESMExports();
  try {
    const files = await storage.list();
    assert.equal(files.length, 100);
    assert.ok(files.every(file => file.name.startsWith('a')));
    assert.ok(peak > 1 && peak <= 16, '동시 lstat 개수 ' + peak);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok((await storage.list()).some(file => file.name === 'changed'));
});

test('다운로드를 연 뒤 추가된 데이터는 응답 크기를 넘어 전송하지 않는다', async t => {
  const root = await directory(t);
  const storage = await FileStorageService.create(root);
  const path = join(root, 'report.txt');
  await writeFile(path, 'start');
  const { size, stream } = await storage.download('report.txt');
  await fs.appendFile(path, 'end');
  const data = Buffer.concat(await stream.toArray());
  assert.equal(data.length, size);
  assert.equal(data.toString(), 'start');
});
