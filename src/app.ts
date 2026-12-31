import { readFile, realpath } from 'node:fs/promises';
import { relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { create as contentDisposition } from 'content-disposition';
import Fastify, { LogController, type FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import { FileError, FileStorageService, hasCode } from './file-storage-service.js';
import { registerSessions } from './session.js';

const fileErrors = {
  invalidName: [400, 'Windows에서 사용할 수 있는 파일명만 입력해 주세요. 폴더 경로는 허용되지 않습니다.'],
  notFound: [404, '파일을 찾을 수 없습니다. 목록을 새로고침해 주세요.'],
  conflict: [409, '같은 이름의 파일이 있습니다. 이름을 바꿔 다시 올려 주세요.'],
} as const;

class UploadError extends Error {
  constructor(readonly status = 400, message = 'file 항목에 파일 하나를 담아 전송해 주세요.') {
    super(message);
  }
}

async function upload(request: FastifyRequest, storage: FileStorageService, signal: AbortSignal) {
  if (!request.isMultipart()) throw new UploadError(415);
  const parts = request.parts();
  const first = await parts.next().catch(() => { throw new UploadError(); });
  if (first.done || first.value.type !== 'file') throw new UploadError();
  const part = first.value;

  // 두 번째 part나 잘린 요청까지 검사한 다음에만 저장소에서 파일을 공개한다.
  async function* contents() {
    try {
      yield* part.file;
      if (part.file.truncated) throw new UploadError(413, '파일이 업로드 크기 제한을 초과했습니다.');
      if (!(await parts.next()).done) throw new UploadError();
    } catch (error) {
      if (error instanceof UploadError) throw error;
      throw new UploadError(400, '파일 전송이 완료되지 않았습니다.');
    }
  }

  try {
    if (part.fieldname !== 'file' || !part.filename) throw new UploadError();
    await storage.save(part.filename, contents(), signal);
    return { name: part.filename };
  } finally {
    if (!part.file.readableEnded) part.file.destroy();
  }
}

function inside(parent: string, path: string) {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

async function loadTls(config: Config) {
  if (!config.tls) return undefined;
  const [cert, key] = await Promise.all([config.tls.cert, config.tls.key].map(path => realpath(path)));
  if (!cert || !key || inside(config.sharedDir, cert) || inside(config.sharedDir, key)) {
    throw new Error('인증서와 개인 키는 공유 폴더 밖에 보관하세요.');
  }
  return { cert: await readFile(cert), key: await readFile(key) };
}

export async function buildApp(config: Config, logger = false) {
  const appDir = fileURLToPath(new URL('.', import.meta.url));
  if (inside(config.sharedDir, appDir) || inside(appDir, config.sharedDir)) {
    throw new Error('프로그램과 공유 폴더를 분리하세요.');
  }
  const https = await loadTls(config);
  const storage = await FileStorageService.create(config.sharedDir);
  const app = Fastify({
    logger,
    logController: new LogController({ disableRequestLogging: true }),
    ...(https && { https }),
    routerOptions: { maxParamLength: 4096 },
    bodyLimit: 4096,
    keepAliveTimeout: 5000,
    requestTimeout: 60 * 60 * 1000,
  });

  await app.register(cookie);
  await app.register(multipart, {
    preservePath: true,
    throwFileSizeLimit: false,
    limits: { files: 1, fields: 0, parts: 1, fileSize: config.maxUploadBytes },
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });

    if (request.method === 'POST' || request.method === 'DELETE') {
      const origin = request.headers.origin;
      const site = request.headers['sec-fetch-site'];
      if ((origin && origin !== request.protocol + '://' + request.host)
          || (site && site !== 'same-origin' && site !== 'none')) {
        return reply.code(403).send({ message: '외부 사이트에서 보낸 요청은 허용되지 않습니다.' });
      }
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof FileError) {
      const [status, message] = fileErrors[error.kind];
      return reply.code(status).send({ message });
    }
    if (error instanceof UploadError) return reply.code(error.status).send({ message: error.message });
    if (hasCode(error, 'ENOSPC') || hasCode(error, 'EDQUOT')) {
      request.log.error({ err: error }, '저장 공간 부족');
      return reply.code(507).send({ message: '서버의 저장 공간이 부족합니다.' });
    }
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
        && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ message: '요청 형식을 확인해 주세요.' });
    }
    request.log.error({ err: error }, '파일 공유 요청 처리 실패');
    return reply.code(503).send({ message: '공유 폴더에 접근할 수 없습니다. 관리자에게 문의해 주세요.' });
  });

  // 공유 폴더와 무관한 고정된 화면 파일만 제공한다.
  const assets = {
    'index.html': 'text/html; charset=utf-8',
    'style.css': 'text/css; charset=utf-8',
    'client.js': 'text/javascript; charset=utf-8',
    'logo.svg': 'image/svg+xml',
  };
  for (const [file, type] of Object.entries(assets)) {
    const body = await readFile(new URL('./public/' + file, import.meta.url));
    app.get(file === 'index.html' ? '/' : '/' + file, (_, reply) => reply.type(type).send(body));
  }

  const requireTeam = registerSessions(app, config.teamKey, !!https);
  app.register(async files => {
    files.addHook('onRequest', requireTeam);
    files.get('/', async () => ({ files: await storage.list(), maxUploadBytes: config.maxUploadBytes }));
    files.post('/', async (request, reply) => {
      const controller = new AbortController();
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) controller.abort();
      });
      const result = await upload(request, storage, controller.signal);
      return reply.code(201).send(result);
    });
    files.route<{ Params: { name: string } }>({
      method: ['GET', 'HEAD'],
      url: '/:name',
      exposeHeadRoute: false,
      async handler(request, reply) {
        const { name } = request.params;
        const { stream, size } = await storage.download(name, request.method === 'HEAD');
        return reply
          .type('application/octet-stream')
          .header('Content-Disposition', contentDisposition(name))
          .header('Content-Length', size)
          .send(stream);
      },
    });
  }, { prefix: '/api/files' });

  return app;
}
