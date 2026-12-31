import { isAbsolute, resolve } from 'node:path';

export function parseSharedDir(args: string[], platform = process.platform): string {
  const [flag, dir] = args;
  if (flag !== '--shared-dir' || !dir?.trim() || args.length !== 2) {
    throw new Error('--shared-dir 뒤에 공유 폴더의 절대 경로 하나를 지정하세요.');
  }

  // Windows의 \folder, C:folder, UNC 및 장치 경로는 로컬 드라이브 절대 경로가 아니다.
  const absolute = platform === 'win32' ? /^[a-z]:[\\/]/i.test(dir) : isAbsolute(dir);
  if (!absolute || dir.includes('\0')) {
    throw new Error('--shared-dir에는 로컬 드라이브의 절대 경로가 필요합니다.');
  }
  return dir;
}

function positiveInteger(name: string, value: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new Error(name + ' 설정은 1 이상 ' + max + ' 이하의 정수여야 합니다.');
  }
  return number;
}

export function readConfig(args: string[], env: NodeJS.ProcessEnv) {
  const sharedDir = resolve(parseSharedDir(args));
  const teamKey = env.TEAM_KEY;
  if (!teamKey || teamKey.trim() !== teamKey || teamKey.length < 32 || teamKey.length > 256) {
    throw new Error('TEAM_KEY에 32~256자의 팀 접근 키를 설정하세요.');
  }
  if (!!env.TLS_CERT_FILE !== !!env.TLS_KEY_FILE) {
    throw new Error('TLS_CERT_FILE과 TLS_KEY_FILE을 함께 지정하세요.');
  }

  return {
    sharedDir,
    teamKey,
    host: env.HOST || '127.0.0.1',
    port: positiveInteger('PORT', env.PORT, 3000, 65535),
    maxUploadBytes: positiveInteger('MAX_UPLOAD_BYTES', env.MAX_UPLOAD_BYTES, 1024 ** 3),
    tls: env.TLS_CERT_FILE && env.TLS_KEY_FILE
      ? { cert: env.TLS_CERT_FILE, key: env.TLS_KEY_FILE }
      : undefined,
  };
}

export type Config = ReturnType<typeof readConfig>;
