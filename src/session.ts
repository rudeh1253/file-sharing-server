import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const SESSION_SECONDS = 12 * 60 * 60;
const COOKIE = 'file_session';

export function registerSessions(app: FastifyInstance, teamKey: string, secure: boolean) {
  const key = Buffer.from(teamKey);
  const sessions = new Map<string, number>();
  const cookieOptions = { httpOnly: true, sameSite: 'strict', path: '/api', secure } as const;

  function authenticated(request: FastifyRequest) {
    const id = request.cookies[COOKIE];
    return !!id && (sessions.get(id) ?? 0) > Date.now();
  }

  app.get('/api/session', async request => ({ authenticated: authenticated(request) }));

  app.post<{ Body: { key?: string } }>('/api/session', async (request, reply) => {
    const input = request.body?.key;
    const supplied = Buffer.from(typeof input === 'string' ? input : '');
    if (supplied.length !== key.length || !timingSafeEqual(key, supplied)) {
      return reply.code(401).send({ message: '팀 접근 키를 확인해 주세요.' });
    }

    const now = Date.now();
    for (const [id, expires] of sessions) {
      if (expires <= now) sessions.delete(id);
    }
    const id = randomBytes(32).toString('base64url');
    sessions.delete(request.cookies[COOKIE] ?? '');
    sessions.set(id, now + SESSION_SECONDS * 1000);
    reply.setCookie(COOKIE, id, { ...cookieOptions, maxAge: SESSION_SECONDS });
    return reply.code(204).send();
  });

  app.delete('/api/session', async (request, reply) => {
    sessions.delete(request.cookies[COOKIE] ?? '');
    reply.clearCookie(COOKIE, cookieOptions);
    return reply.code(204).send();
  });

  return async function requireTeam(request: FastifyRequest, reply: FastifyReply) {
    if (!authenticated(request)) {
      return reply.code(401).send({ message: '팀 접근 키로 다시 로그인해 주세요.' });
    }
  };
}
