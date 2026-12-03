import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHttp } from './http.js';
import { createService } from './service.js';

async function main() {
  const configPath = process.env.CASEWORK_CONFIG;
  if (!configPath) {
    throw new Error('通过 CASEWORK_CONFIG 指定站点与操作者配置文件');
  }
  const filename = resolve(process.env.CASEWORK_DB ?? 'state/cases.sqlite');
  const port = Number(process.env.PORT ?? '4371');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT 应为 1 到 65535 的整数');
  }
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  const api = createService(config, filename);
  const server = createHttp(api);
  server.on('error', error => {
    console.error(error.message);
    api.close();
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => console.log(`快维工单监听 127.0.0.1:${port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(() => api.close()));
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
