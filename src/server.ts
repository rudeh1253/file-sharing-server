import { buildApp } from './app.js';
import { readConfig } from './config.js';

try {
  const config = readConfig(process.argv.slice(2), process.env);
  const app = await buildApp(config, true);
  await app.listen({ host: config.host, port: config.port });

  const stop = async () => {
    try {
      await app.close();
    } catch (error) {
      app.log.error(error);
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (error) {
  console.error('파일 공유 서버를 시작할 수 없습니다.', error);
  process.exitCode = 1;
}
