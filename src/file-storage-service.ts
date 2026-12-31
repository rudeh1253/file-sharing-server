import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  link, lstat, mkdir, open, readdir, readFile, realpath, unlink, writeFile,
} from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { TEMP_DIR, validFilename } from './filename.js';

const STAT_CONCURRENCY = 16;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MARKER = 'file-sharing-server-v1:';

export class FileError extends Error {
  constructor(readonly kind: 'invalidName' | 'conflict' | 'notFound') {
    super(kind);
  }
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function sameFile(first: BigIntStats, second: BigIntStats) {
  return first.dev === second.dev && first.ino === second.ino;
}

function abandoned(name: string, owner: string) {
  const [tag, pid, id, extension, extra] = name.split('.');
  if (tag !== owner || !pid || !/^[1-9]\d{0,9}$/.test(pid) || !id || !UUID.test(id)
      || extension !== 'part' || extra !== undefined) return false;
  try {
    // 재시작 도중 이전 프로세스가 아직 전송하는 파일은 남겨 둔다.
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return hasCode(error, 'ESRCH');
  }
}

async function directory(path: string, expected?: BigIntStats) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || relative(path, await realpath(path)) !== ''
      || (expected && !sameFile(info, expected))) {
    throw new Error('일반 폴더가 아니거나 실제 경로가 변경되었습니다. ' + path);
  }
  return info;
}

// 처음 생성한 폴더에만 표식을 남긴다. 이미 있는 빈 폴더도 임의로 사용하지 않는다.
async function prepareTemp(path: string) {
  const markerPath = join(path, '.owner');
  let created = false;
  try {
    await mkdir(path, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
  }
  const info = await directory(path);
  if (created) {
    await writeFile(markerPath, MARKER + randomUUID(), { flag: 'wx', mode: 0o600 });
  }

  const invalid = new Error(TEMP_DIR + ' 폴더가 이미 존재하며 서버 전용 표식을 확인할 수 없습니다.');
  const marker = await lstat(markerPath).catch(error => {
    if (hasCode(error, 'ENOENT')) throw invalid;
    throw error;
  });
  if (!marker.isFile() || marker.size !== MARKER.length + 36) throw invalid;
  const value = await readFile(markerPath, 'utf8');
  const owner = value.slice(MARKER.length);
  if (!value.startsWith(MARKER) || !UUID.test(owner)) throw invalid;
  return { info, owner };
}

export interface SharedFile {
  name: string;
  size: number;
  mtime: string;
}

export class FileStorageService {
  private constructor(
    private readonly root: string,
    private readonly rootInfo: BigIntStats,
    private readonly temp: string,
    private readonly tempInfo: BigIntStats,
    private readonly owner: string,
  ) {}

  static async create(sharedDir: string) {
    if (!isAbsolute(sharedDir) || basename(sharedDir).toLowerCase() === TEMP_DIR) {
      throw new Error('공유 폴더로 사용할 수 없는 경로입니다.');
    }
    const root = resolve(sharedDir);
    const rootInfo = await directory(root);
    await readdir(root);
    const temp = join(root, TEMP_DIR);
    const { info, owner } = await prepareTemp(temp);
    const storage = new FileStorageService(root, rootInfo, temp, info, owner);

    // Windows ACL은 access()만으로 확인할 수 없다. 실제 저장과 같은 작업으로 권한을 검사한다.
    const probe = storage.tempPath();
    const target = join(root, '.file-sharing-check-' + randomUUID());
    await writeFile(probe, '', { flag: 'wx', mode: 0o600 });
    try {
      await link(probe, target);
      await unlink(target);
    } finally {
      await unlink(probe);
    }

    for (const entry of await readdir(temp, { withFileTypes: true })) {
      if (entry.isFile() && abandoned(entry.name, owner)) {
        await unlink(join(temp, entry.name));
      }
    }
    return storage;
  }

  private tempPath() {
    return join(this.temp, [this.owner, process.pid, randomUUID(), 'part'].join('.'));
  }

  private async checkDirectories() {
    await directory(this.root, this.rootInfo);
    await directory(this.temp, this.tempInfo);
  }

  async list(): Promise<SharedFile[]> {
    await directory(this.root, this.rootInfo);
    const entries = await readdir(this.root, { withFileTypes: true });
    const files: SharedFile[] = [];
    const pending = entries.values();
    const worker = async () => {
      for (const entry of pending) {
        if (!entry.isFile() || !validFilename(entry.name)) continue;
        try {
          const info = await lstat(join(this.root, entry.name));
          if (info.isFile()) {
            files.push({ name: entry.name, size: info.size, mtime: info.mtime.toISOString() });
          }
        } catch (error) {
          if (!hasCode(error, 'ENOENT')) throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: STAT_CONCURRENCY }, worker));
    await directory(this.root, this.rootInfo);
    return files.sort((a, b) => b.mtime.localeCompare(a.mtime) || a.name.localeCompare(b.name, 'ko'));
  }

  async save(name: string, source: AsyncIterable<Uint8Array>, signal: AbortSignal) {
    if (!validFilename(name)) throw new FileError('invalidName');
    await this.checkDirectories();
    const temporary = this.tempPath();
    const file = await open(temporary, 'wx', 0o600);
    let identity: BigIntStats | undefined;
    try {
      identity = await file.stat({ bigint: true });
      await pipeline(source, file.createWriteStream({ flush: true }), { signal });
      await this.checkDirectories();
      if (!sameFile(identity, await lstat(temporary, { bigint: true }))) {
        throw new Error('업로드 중 임시 파일이 변경되었습니다.');
      }
      signal.throwIfAborted();

      // 같은 볼륨에서 link는 완성된 파일만 한 번에 공개하고 기존 이름을 덮어쓰지 않는다.
      try {
        await link(temporary, join(this.root, name));
      } catch (error) {
        if (hasCode(error, 'EEXIST')) throw new FileError('conflict');
        if (hasCode(error, 'ENAMETOOLONG')) throw new FileError('invalidName');
        throw error;
      }
    } finally {
      await file.close();
      await this.checkDirectories();
      const remaining = await lstat(temporary, { bigint: true }).catch(error => {
        if (!hasCode(error, 'ENOENT')) throw error;
      });
      if (identity && remaining && sameFile(identity, remaining)) await unlink(temporary);
    }
  }

  async download(name: string, metadataOnly = false) {
    if (!validFilename(name)) throw new FileError('invalidName');
    await directory(this.root, this.rootInfo);
    const path = join(this.root, name);
    try {
      const before = await lstat(path, { bigint: true });
      if (!before.isFile() || relative(path, await realpath(path)) !== '') {
        throw new FileError('notFound');
      }
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const info = await file.stat({ bigint: true });
        await directory(this.root, this.rootInfo);
        if (!info.isFile() || !sameFile(before, info)) throw new FileError('notFound');
        const size = Number(info.size);
        if (metadataOnly || size === 0) {
          await file.close();
          return { size, stream: undefined };
        }
        // 전송 중 파일이 커져도 Content-Length 이후의 바이트는 보내지 않는다.
        return { size, stream: file.createReadStream({ end: size - 1 }) };
      } catch (error) {
        await file.close();
        throw error;
      }
    } catch (error) {
      if (hasCode(error, 'ENOENT') || hasCode(error, 'ELOOP') || hasCode(error, 'ENAMETOOLONG')) {
        throw new FileError('notFound');
      }
      throw error;
    }
  }
}
