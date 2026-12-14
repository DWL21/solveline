import { serve } from '@hono/node-server';
import { resolve } from 'node:path';
import { createApp } from './app.ts';
import { BackupJob } from './backup.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db-node.ts';
import { HttpJudge } from './judge.ts';
import { R2ObjectStore, WorkerR2Store } from '@solveline/judge/r2';
import { log, registerSecret } from './redact.ts';

const config = loadConfig();
registerSecret(config.sessionSecret);
registerSecret(config.google?.clientSecret);
registerSecret(config.adminPassword);
registerSecret(config.r2?.secretAccessKey);
registerSecret(config.judgeSecret);
registerSecret(config.r2ProxySecret);
registerSecret(config.importer?.apiKey);
if (!config.adminPassword) log.warn('[config] ACCESS_PASSWORD가 없어 관리자 모드를 열 수 없습니다.');
if (!config.google) log.warn('[config] GOOGLE_CLIENT_ID·GOOGLE_CLIENT_SECRET이 없어 로그인할 수 없습니다.');
if (!config.ownerEmail) log.warn('[config] OWNER_EMAIL이 없어 예전 데이터를 넘겨받을 계정이 없습니다.');

config.dataDir = resolve(config.dataDir);
const db = openDb(config.dataDir);
const judge = new HttpJudge(config.judgeUrl, config.judgeSecret);
/** 카탈로그를 올릴 곳: R2 키가 있으면 직접, 없으면 Worker를 거친다 */
function objectStoreOf() {
  if (config.r2) return new R2ObjectStore(config.r2);
  return config.r2ProxySecret ? new WorkerR2Store(config.webOrigin, config.r2ProxySecret) : null;
}
const objectStore = objectStoreOf();
const { app, submissions, catalog } = createApp({ config, db, judge, objectStore });

if (catalog) {
  // R2와 맞춘다: 바뀐 문제를 올린다(처음 켤 때 전체 이전). 히든 테스트셋은 judge가 올린다.
  // 배포 중에는 Worker(새 R2 경로)가 API보다 늦게 올라올 수 있으므로 성공할 때까지 1분마다 다시 시도한다(최대 1시간).
  const syncCatalog = async () => {
    for (let attempt = 1; attempt <= 60; attempt++) {
      try {
        const r = await catalog.sync();
        log.info(`[catalog] R2 게시: 문제 ${r.problems}개, 목록 ${r.index ? '갱신' : '그대로'}`);
        return;
      } catch (e) {
        log.error(`[catalog] R2 동기화 실패(${attempt}번째, 1분 뒤 다시)`, e);
        await new Promise((r) => setTimeout(r, 60_000).unref());
      }
    }
  };
  void syncCatalog();
} else log.info('[catalog] R2 설정이 없어 게시하지 않습니다(SQLite·로컬 테스트셋만 사용).');
const backup = new BackupJob(db, config.dataDir, submissions);
backup.start();

const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) =>
  log.info(`solveline-api :${port} (judge=${config.judgeUrl})`),
);

const shutdown = () => {
  backup.stop();
  server.close(() => {
    db.close();
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
