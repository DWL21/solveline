import { Hono, type Context } from 'hono';
import { getSignedCookie, setSignedCookie, deleteCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { z } from 'zod';

/** 테스트 전용 로그인 요청 */
const TestSessionRequest = z.object({ email: z.string().trim().toLowerCase().max(254).pipe(z.email()), name: z.string().max(100).optional(), editor: z.boolean().optional() });
import {
  Bookmark,
  CatalogIndex,
  MyProblemState,
  MyProblemSummary,
  Collection,
  CollectionInput,
  CollectionItemsInput,
  Folder,
  FolderInput,
  Problem,
  ProblemInput,
  CatalogProblem,
  ProblemPatch,
  ProblemSummary,
  HiddenCases,
  ProblemTimer,
  RunRequest,
  RunResult,
  Submission,
  JudgeStatus,
  verifyJudge,
  lastSubmissionOf,
  type TestCase,
  SubmissionDetail,
  SubmissionHistory,
  SubmissionRequest,
  Runtime,
  Session,
  SESSION_COOKIE,
  LEGACY_SESSION_COOKIE,
  PublicConfig,
  AdminLogin,
  AdminSession,
  AdminUser,
  AdminUserDetail,
  SignupSettings,
  DailyAdminOverview,
  DailyInbox,
  DailySettings,
  DailySettingsInput,
  DAILY_AUTHOR_GUIDE,
  DAILY_BANK_PATH,
  DAILY_TOPICS,
  dailyBatchTask,
  DailyBankCall,
  DailyBankTools,
  DailyBulkInput,
  DailyBulkResult,
  DailyBulkStatusInput,
  DailyProblemDetail,
  DailyProblemInput,
  DailyProblemStatus,
  DailyProblemSummary,
  DailySaveResult,
  type DailyBankToolName,
  type DailyProblemData,
  type DailyVerifyResult,
  DailyPauseInput,
  DailySendResult,
  DailySubscribeInput,
  DailySubscribeResult,
  DailyTestInput,
  CodeSet,
  RoleInput,
  SignupPending,
  SignupRequest,
  TERMS_VERSION,
  PRIVACY_VERSION,
  TEMPORARY_EMAIL_DOMAIN,
  isTemporaryEmail,
  ImportDraft,
  ImportRequest,
  PublishImport,
  MAX_OWNED_PROBLEMS,
  OwnedProblemSummary,
} from '@solveline/shared';
import type { Config } from './config.ts';
import { SignupSettingsStore, CollectionStore, FolderStore, ProblemStore, StoreError, UserStore, type GoogleProfile } from './db.ts';
import type { Db } from './db-node.ts';
import { passwordMatches } from './auth/password.ts';
import { challengeOf, GoogleAuthError, googleClient, newVerifier, type GoogleClient } from './auth/google.ts';
import { memoryLimiters, type LimiterFactory } from './auth/rate-limit.ts';
import { SessionStore } from './auth/sessions.ts';
import { JudgeError, type Judge } from './judge.ts';
import { isTerminal, SubmissionStore } from './submissions.ts';
import { buildCatalog, CatalogPublisher } from './catalog.ts';
import { sqliteSql, type Sql } from './sql.ts';
import type { ObjectStore } from '@solveline/judge/r2';
import { confirmMail, DailyStore, escapeHtml, kstDate, normalizeEmail, problemMail, runDailyTick, sendFirstProblem, verifyWebhook } from './daily.ts';
import { MailSendError, ResendSender, type MailSender } from './mail-sender.ts';
import { codexExtractor, createImporter, ImportError, type ProblemImporter } from './importer.ts';
import { log } from './redact.ts';
import { decodeJson, encodeJson, randomInt, sha256Hex } from './crypto.ts';

type Status = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502 | 503;

export type AppDeps = {
  config: Config;
  /** pahidc·테스트의 better-sqlite3. Worker는 sql(D1)만 준다 */
  db?: Db;
  /** 저장소가 쓰는 SQL. 없으면 db(better-sqlite3)를 쓴다. Worker에서는 D1 */
  sql?: Sql;
  /** runner 여러 대. 디스패처가 빈 슬롯에 나눠 보낸다. */
  /** 채점 서비스(pahidc). 실행·대기열·히든 테스트셋은 judge가 맡는다 */
  judge: Judge;
  /** 공용 문제 데이터·테스트셋을 게시할 R2. 없으면 게시하지 않는다(데이터는 SQLite·로컬 파일에만) */
  objectStore?: ObjectStore | null;
  /** 요청 제한 저장소. 없으면 프로세스 메모리. Worker에서는 D1(rate_limits) */
  limiters?: LimiterFactory;
  /** 테스트에서 Google 대신 끼워 넣는다. 없으면 config.google로 만든다. */
  google?: GoogleClient | null;
  /** 테스트에서 Resend 대신 끼워 넣는다. 없으면 config.daily로 만든다 */
  mailSender?: MailSender | null;
  /** 테스트에서 Codex 프록시 대신 끼워 넣는다. 없으면 config.importer로 만든다(없으면 가져오기가 꺼진다) */
  importer?: ProblemImporter | null;
  now?: () => number;
};

/** userId가 null이면 비회원(공개 조회 경로에서만) */
type Env = { Variables: { userId: string; editor: boolean } };
type GuestEnv = { Variables: { userId: string | null; editor: boolean } };

const OAUTH_COOKIE = 'solveline_oauth';
const SIGNUP_COOKIE = 'solveline_signup';
const ADMIN_COOKIE = 'solveline_admin';
/** 관리자 모드(마스터) 세션 길이 */
const ADMIN_TTL_MS = 12 * 3_600_000;
/** Google 로그인 왕복·약관 동의에 주는 시간 */
const FLOW_TTL_S = 600;

/** 로그인 뒤 돌아갈 경로. 같은 사이트 안의 경로만 허용한다(열린 리디렉션 방지). */
const safeNext = (v: string | undefined) => (v && /^\/(?![/\\])/.test(v) && v.length < 300 ? v : '/');

const encode = encodeJson;
const decode = decodeJson;

const fail = (c: Context, status: Status, code: string, message: string) => c.json({ error: { code, message } }, status);
/** 받아들이지 않은 제출: 503이면 다시 시도할 시각(Retry-After)도 알린다 */
const refuse = (c: Context, [status, code, message, retryAfter]: [Status, string, string, number?]) => {
  if (retryAfter) c.header('Retry-After', String(retryAfter));
  return fail(c, status, code, message);
};
/** 사용자당 동시에 대기·실행할 수 있는 수(0011 6장 2번)와, 결과를 못 들은 기록을 무시하는 기간 */
const RUN_ACTIVE = 2;
const SUBMIT_ACTIVE = 1;
const ACTIVE_WINDOW_MS = 10 * 60_000;

/** 응답을 공유 계약 스키마로 검증한 뒤 { data } 봉투로 보낸다. */
function ok<T extends z.ZodType>(c: Context, schema: T, data: z.input<T>) {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ');
    log.error(`[contract] ${c.req.path} 응답이 계약과 다릅니다: ${issues}`);
    return fail(c, 500, 'contract_violation', '응답 형식 오류가 발생했습니다.');
  }
  return c.json({ data: parsed.data });
}

async function readJson<T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T> | null> {
  try {
    const parsed = schema.safeParse(await c.req.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}


/** 메일 링크가 여는 작은 안내 화면. 메일 보안 검사가 링크를 미리 열어도 처리되지 않도록 action이 있으면 버튼을 눌러야 한다 */
const dailyPage = (title: string, message: string, action?: { url: string; label: string }) =>
  `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head><body style="margin:0;font:15px/1.6 -apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;color:#111;background:#fff"><main style="max-width:480px;margin:0 auto;padding:48px 20px"><h1 style="font-size:21px;margin:0 0 12px">${title}</h1><p style="margin:0 0 20px">${message}</p>${action ? `<form method="post" action="${action.url}"><button type="submit" style="background:#111;color:#fff;border:0;border-radius:6px;padding:12px 20px;font:inherit;font-weight:700;cursor:pointer">${action.label}</button></form>` : ''}</main></body></html>`;

const clientIp = (c: Context) =>
  c.req.header('cf-connecting-ip') ?? c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local';

export function createApp(deps: AppDeps) {
  const { config, db, judge } = deps;
  const sql = deps.sql ?? (db ? sqliteSql(db) : null);
  if (!sql) throw new Error('db 또는 sql이 필요합니다.');
  const now = deps.now ?? Date.now;
  const sessions = new SessionStore(sql, config.sessionTtlMs);
  const temporaryTtlMs = Math.min(config.sessionTtlMs, 24 * 3_600_000);
  const temporarySessions = new SessionStore(sql, temporaryTtlMs);
  const problems = new ProblemStore(sql);
  const submissions = new SubmissionStore(sql);
  const folders = new FolderStore(sql);
  const collections = new CollectionStore(sql);
  const users = new UserStore(sql);
  const signupSettings = new SignupSettingsStore(sql);
  const catalogSource = async () => ({ problems: await problems.catalogProblems(), folders: await folders.list(null), collections: await collections.list() });
  const catalog = deps.objectStore
    ? new CatalogPublisher(deps.objectStore, catalogSource, { problem: (id) => problems.publicCatalogProblem(id), collections: () => collections.list() })
    : null;
  const configuredGoogle = () => (config.google ? googleClient(config.google.clientId, config.google.clientSecret) : null);
  const google = deps.google === undefined ? configuredGoogle() : deps.google;
  const redirectUri = `${config.webOrigin}/api/auth/google/callback`;
  // 로그인 왕복 남용 방지: IP별 분당 20회
  const limiter = deps.limiters ?? memoryLimiters;
  const authLimit = limiter('auth', 20, 60_000);
  // 마스터 비밀번호 대입 방지: IP별 분당 5회, 전체 시간당 60회
  const adminLimit = limiter('admin', 5, 60_000);
  const adminGlobalLimit = limiter('admin-all', 60, 3_600_000);
  // 실행·채점: 사용자별 분당 30회
  const runLimit = limiter('run', 30, 60_000);
  // 일일 메일 구독: IP별 시간당 5회, 주소별 하루 3회, 인증 메일은 무료 발송 한도를 지키려고 전체 하루 10통
  const dailyIpLimit = limiter('daily-ip', 5, 3_600_000);
  const dailyEmailLimit = limiter('daily-email', 3, 86_400_000);
  const dailyConfirmLimit = limiter('daily-confirm', 10, 86_400_000);
  const daily = new DailyStore(sql);
  const dailyConfig = config.daily;
  const mailSender = deps.mailSender === undefined ? (dailyConfig ? new ResendSender(dailyConfig.resendApiKey) : null) : deps.mailSender;
  const importer = deps.importer === undefined ? (config.importer ? createImporter(codexExtractor(config.importer)) : null) : deps.importer;
  // 문제 가져오기(해석 비용): 사용자별 시간당 10회, 하루 30회
  const importLimit = limiter('import', 10, 3_600_000);
  const importDayLimit = limiter('import-day', 30, 86_400_000);

  const app = new Hono<Env>();

  app.use('*', secureHeaders());
  app.use('/api/*', cors({ origin: config.webOrigin, credentials: true, allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], allowHeaders: ['content-type', 'x-draft-owner'] }));
  app.onError((err, c) => {
    if (err instanceof StoreError) return fail(c, err.code === 'duplicate_name' ? 409 : 400, err.code, err.message);
    if (err instanceof ImportError) return fail(c, err.status, err.code, err.message);
    if (err instanceof JudgeError) return fail(c, err.status === 400 || err.status === 404 || err.status === 409 ? err.status : 502, err.code, err.message);
    log.error(`[api] ${c.req.path}`, err);
    return fail(c, 500, 'internal', '요청을 처리하지 못했습니다.');
  });
  app.notFound((c) => fail(c, 404, 'not_found', '없는 경로입니다.'));

  // 공용 문제 데이터를 바꾸는 요청(편집 권한·관리자 모드)이 성공하면 메모리의 목록을 버리고, R2가 있으면 게시한 뒤 응답한다.
  // 그래야 편집한 사람이 바로 새로 읽을 때(?fresh=1) 새 내용을 받는다.
  const CATALOG_WRITE = /^\/api\/(problems|collections|admin\/collections|admin\/problems)(\/|$)/;
  let built: { at: number; cat: ReturnType<typeof buildCatalog> } | null = null;
  app.use('/api/*', async (c, next) => {
    await next();
    if (c.req.method === 'GET' || c.res.status >= 400 || !CATALOG_WRITE.test(c.req.path)) return;
    if (!c.req.path.startsWith('/api/admin/') && !c.get('editor')) return;
    built = null;
    if (!catalog) return;
    try {
      // 바뀐 문제만 게시한다(전체를 다시 만들면 Worker CPU 한도를 넘는다)
      const m = /^\/api\/(?:admin\/)?problems\/([^/]+)/.exec(c.req.path);
      const creating = c.req.method === 'POST' && (c.req.path === '/api/problems' || c.req.path === '/api/problems/import');
      const ids = m && !creating ? [decodeURIComponent(m[1]!)] : [];
      if (creating) ids.push(((await c.res.clone().json()) as { data: { id: string } }).data.id);
      // 문제를 지우면 그 문제가 컬렉션에서도 빠진다
      const collectionsChanged = c.req.path.includes('/collections') || (c.req.method === 'DELETE' && !!m);
      await catalog.publish({ problemIds: ids, collections: collectionsChanged });
    } catch (e) {
      // 게시에 실패해도 SQLite에는 저장됐다. 다음 변경이나 재시작 때 다시 맞춘다.
      log.error('[catalog] R2 게시 실패', e);
    }
  });

  // ─── 일일 메일 구독(공개) ───
  // 주소가 이미 구독 중인지 알 수 없게, 신청은 어떤 경우든 같은 응답을 준다.
  app.post('/api/public/daily/subscribe', async (c) => {
    if (!dailyConfig || !mailSender) return fail(c, 503, 'daily_unavailable', '아직 구독을 받고 있지 않아요.');
    const retry = await dailyIpLimit.hit(clientIp(c));
    if (retry) return fail(c, 429, 'rate_limited', '잠시 뒤에 다시 시도해 주세요.');
    if (!c.req.header('content-type')?.toLowerCase().startsWith('application/json')) return fail(c, 400, 'invalid_request', '요청을 확인해 주세요.');
    const input = await readJson(c, DailySubscribeInput);
    if (!input) return fail(c, 400, 'invalid_request', '이메일과 수신 동의를 확인해 주세요.');
    const email = normalizeEmail(input.email);
    if (isTemporaryEmail(email)) return fail(c, 400, 'invalid_request', '받을 수 있는 이메일 주소를 넣어 주세요.');
    const accepted = () => ok(c, DailySubscribeResult, { status: 'pending' });
    const existing = await daily.byEmail(email);
    if (existing && ['active', 'bounced', 'complained'].includes(existing.status)) return accepted();
    if ((await daily.activeCount()) >= dailyConfig.maxSubscribers) return fail(c, 409, 'daily_full', '구독 인원이 다 찼어요.');
    if (await dailyEmailLimit.hit(await sha256Hex(email))) return accepted();
    if (await dailyConfirmLimit.hit('all')) return fail(c, 429, 'rate_limited', '오늘 신청이 많아요. 내일 다시 시도해 주세요.');
    const token = await daily.startPending(email, now());
    const confirmUrl = `${config.webOrigin}/api/public/daily/confirm?token=${encodeURIComponent(token)}`;
    try {
      await mailSender.sendBatch([confirmMail({ from: dailyConfig.from, to: email, confirmUrl })], `daily-confirm-${(await sha256Hex(token)).slice(0, 32)}`);
    } catch (e) {
      log.error('[daily] 인증 메일 발송 실패', e);
      return fail(c, 502, 'mail_failed', '메일을 보내지 못했어요. 잠시 뒤에 다시 시도해 주세요.');
    }
    return accepted();
  });

  const tokenAction = (c: Context) => `?token=${encodeURIComponent(c.req.query('token') ?? '')}`;

  app.get('/api/public/daily/confirm', (c) =>
    c.html(dailyPage('구독 확인', '아래 버튼을 누르면 평일 아침마다 한 문제를 보내 드려요.', { url: `/api/public/daily/confirm${tokenAction(c)}`, label: '구독 확인하기' })));

  app.post('/api/public/daily/confirm', async (c) => {
    if (!dailyConfig) return c.html(dailyPage('구독 확인', '아직 구독을 받고 있지 않아요.'), 503);
    const result = await daily.confirm(c.req.query('token') ?? '', now(), dailyConfig.maxSubscribers);
    if (result === 'confirmed') return c.html(dailyPage('구독을 시작했어요', '다음 평일 아침부터 메일을 보내 드려요.'));
    if (result === 'full') return c.html(dailyPage('구독 인원이 다 찼어요', '자리가 나면 다시 신청해 주세요.'), 409);
    return c.html(dailyPage('링크가 만료됐어요', '이미 확인했거나 24시간이 지난 링크예요. 필요하면 다시 신청해 주세요.'), 400);
  });

  app.get('/api/public/daily/unsubscribe', (c) =>
    c.html(dailyPage('수신거부', '아래 버튼을 누르면 일일 메일을 더 보내지 않아요.', { url: `/api/public/daily/unsubscribe${tokenAction(c)}`, label: '수신거부하기' })));

  // 메일 앱의 원클릭 수신거부(List-Unsubscribe-Post)도 이 경로로 온다
  app.post('/api/public/daily/unsubscribe', async (c) => {
    await daily.unsubscribe(c.req.query('token') ?? '', now());
    return c.html(dailyPage('수신거부했어요', '앞으로 일일 메일을 보내지 않아요.'));
  });

  // 읽기 전용이라 메일 스캐너가 먼저 열어도 바뀌는 것이 없다
  app.get('/api/public/daily/hint', async (c) => {
    const problem = await daily.problemByHintToken(c.req.query('token') ?? '');
    if (!problem?.hint) return c.html(dailyPage('문제 힌트', '볼 수 있는 내용이 없어요.'), 404);
    return c.html(dailyPage(`${escapeHtml(problem.title)} 힌트`, escapeHtml(problem.hint).replace(/\n/g, '<br>')));
  });

  /** 일일 미니 문제는 카탈로그(목록)에 없으므로 링크로 연 문제 내용을 여기서 준다. id는 추측할 수 없는 UUID다 */
  app.get('/api/public/daily/problems/:id', async (c) => {
    const id = c.req.param('id');
    const p = (await daily.isBankProblem(id)) ? await problems.catalogProblem(id, null) : null;
    return p ? ok(c, CatalogProblem, p) : fail(c, 404, 'not_found', '없는 문제입니다.');
  });

  app.post('/api/public/daily/webhook/resend', async (c) => {
    const secret = dailyConfig?.webhookSecret;
    if (!secret) return fail(c, 404, 'not_found', '없는 경로입니다.');
    const body = await c.req.text();
    const headers = { id: c.req.header('svix-id'), timestamp: c.req.header('svix-timestamp'), signature: c.req.header('svix-signature') };
    if (!(await verifyWebhook(secret, headers, body, now()))) return fail(c, 401, 'invalid_signature', '서명이 맞지 않습니다.');
    const event = JSON.parse(body) as { type?: string; data?: { to?: string[]; bounce?: { type?: string } } };
    const reason = event.type === 'email.complained' ? 'complained' : event.type === 'email.bounced' && event.data?.bounce?.type === 'Permanent' ? 'bounced' : null;
    if (reason) for (const to of event.data?.to ?? []) await daily.stop(normalizeEmail(to), reason, now());
    return c.json({ data: { received: true } });
  });

  // ─── 공개 ───
  app.get('/api/health', async (c) => c.json({ data: { status: 'up' } }));

  const readSession = async (c: Context) => {
    const id = (await getSignedCookie(c, config.sessionSecret, SESSION_COOKIE)) || (await getSignedCookie(c, config.sessionSecret, LEGACY_SESSION_COOKIE));
    if (!id) return null;
    const s = await sessions.validate(id, now());
    return s ? { id, ...s } : null;
  };

  const flowCookie = { path: '/api/auth', httpOnly: true, secure: config.secureCookie, sameSite: 'Lax' as const, maxAge: FLOW_TTL_S };
  const sessionCookie = { path: '/', httpOnly: true, secure: config.secureCookie, sameSite: 'Lax' as const };

  const startSession = async (c: Context, userId: string, temporary = false) => {
    const s = await (temporary ? temporarySessions : sessions).create(userId, now());
    // Google에서 돌아오는 첫 이동에도 실리도록 Lax (변경 요청은 CORS·JSON 본문으로 막는다)
    await setSignedCookie(c, SESSION_COOKIE, s.id, config.sessionSecret, {
      ...sessionCookie,
      expires: new Date(s.expiresAt),
      maxAge: Math.floor((temporary ? temporaryTtlMs : config.sessionTtlMs) / 1000),
    });
    return s;
  };

  const isOwner = (email: string) => !!config.ownerEmail && email === config.ownerEmail;

  /** 운영자 계정이면 비밀번호 로그인 시절의 작성 코드·풀이 기록을 넘겨받는다 */
  const claimIfOwner = async (userId: string, email: string) => {
    if (!isOwner(email)) return;
    const n = await users.claimLegacy(userId);
    if (n) log.info(`[auth] 예전 데이터 ${n}건을 운영자 계정으로 옮겼습니다.`);
  };

  const sessionBody = async (s: { expiresAt: number; userId: string } | null) => {
    const u = s ? await users.byId(s.userId) : null;
    return u && s
      ? { authenticated: true, expiresAt: new Date(s.expiresAt).toISOString(), user: { email: u.email, name: u.name, picture: u.picture, editor: u.editor, owner: isOwner(u.email) } }
      : { authenticated: false, expiresAt: null, user: null };
  };

  app.get('/api/public/config', async (c) =>
    ok(c, PublicConfig, {
      googleEnabled: !!google,
      signupEnabled: await signupSettings.enabled(),
      contactEmail: config.contactEmail,
      importEnabled: !!importer,
      termsVersion: TERMS_VERSION,
      privacyVersion: PRIVACY_VERSION,
    }),
  );

  const authLimited = async (c: Context) => {
    const retry = await authLimit.hit(clientIp(c), now());
    if (!retry) return null;
    c.header('Retry-After', String(retry));
    return fail(c, 429, 'rate_limited', '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  };

  /** 로그인·회원가입 모두 여기서 시작한다. 가입 여부는 Google에서 돌아온 뒤 판단한다. */
  app.get('/api/auth/google/start', async (c) => {
    const blocked = await authLimited(c);
    if (blocked) return blocked;
    if (!google) return fail(c, 503, 'auth_not_configured', 'Google 로그인이 설정되지 않았습니다.');
    const state = newVerifier();
    const verifier = newVerifier();
    await setSignedCookie(c, OAUTH_COOKIE, encode({ state, verifier, next: safeNext(c.req.query('next')) }), config.sessionSecret, flowCookie);
    return c.redirect(google.authUrl({ state, challenge: await challengeOf(verifier), redirectUri }), 302);
  });

  app.get('/api/auth/google/callback', async (c) => {
    const back = (code: string) => c.redirect(`/?auth_error=${code}`, 302);
    const limited = await authLimited(c);
    if (limited) return back('rate_limited');
    if (!google) return back('auth_not_configured');
    const flow = decode<{ state: string; verifier: string; next: string }>(await getSignedCookie(c, config.sessionSecret, OAUTH_COOKIE));
    deleteCookie(c, OAUTH_COOKIE, flowCookie);
    const { code, state, error } = c.req.query();
    if (error) return back(error === 'access_denied' ? 'cancelled' : 'google_error');
    if (!flow || !code || !state || state !== flow.state) return back('invalid_state');

    let profile: GoogleProfile;
    try {
      profile = await google.exchange({ code, verifier: flow.verifier, redirectUri });
    } catch (e) {
      log.warn(`[auth] Google 인증 실패: ${e instanceof GoogleAuthError ? e.message : String(e)}`);
      return back('google_error');
    }
    const user = await users.byGoogleSub(profile.sub);
    if (user) {
      await users.touch(user.id, profile);
      await claimIfOwner(user.id, profile.email);
      await startSession(c, user.id);
      log.info(`[auth] 로그인 user=${user.id}`);
      return c.redirect(flow.next, 302);
    }
    if (!await signupSettings.enabled()) return back('signup_closed');
    // 새 사용자: 약관 동의 화면으로. Google 프로필은 서명한 쿠키에 잠시 둔다.
    await setSignedCookie(c, SIGNUP_COOKIE, encode({ profile, next: flow.next, exp: now() + FLOW_TTL_S * 1000 }), config.sessionSecret, flowCookie);
    return c.redirect('/signup', 302);
  });

  const readPending = async (c: Context) => {
    const p = decode<{ profile: GoogleProfile; next: string; exp: number }>(await getSignedCookie(c, config.sessionSecret, SIGNUP_COOKIE));
    return p && p.exp > now() && p.profile?.sub ? p : null;
  };

  /** 지금 세션이 임시 계정이면 그 세션과 사용자 */
  const temporaryUser = async (c: Context) => {
    const s = await readSession(c);
    const u = s ? await users.byId(s.userId) : null;
    return s && u && isTemporaryEmail(u.email) ? { session: s, user: u } : null;
  };

  app.get('/api/auth/signup', async (c) => {
    if (!await signupSettings.enabled()) return fail(c, 403, 'signup_closed', '신규 가입이 중지되어 있습니다. 기존 회원은 로그인할 수 있습니다.');
    const p = await readPending(c);
    if (!p) return fail(c, 404, 'no_pending_signup', '가입 대기 중인 Google 계정이 없습니다. 다시 시도하세요.');
    return ok(c, SignupPending, { email: p.profile.email, name: p.profile.name, picture: p.profile.picture, fromTemporary: !!(await temporaryUser(c)) });
  });

  app.post('/api/auth/signup', async (c) => {
    const p = await readPending(c);
    if (!p) return fail(c, 404, 'no_pending_signup', '가입 대기 중인 Google 계정이 없습니다. 다시 시도하세요.');
    const body = await readJson(c, SignupRequest);
    if (!body) return fail(c, 400, 'consent_required', '필수 항목에 모두 동의해야 가입할 수 있습니다.');
    // 본문을 읽는 동안 설정이 바뀔 수 있으므로 계정 생성 직전에 다시 검사한다.
    if (!await signupSettings.enabled()) return fail(c, 403, 'signup_closed', '신규 가입이 중지되어 있습니다. 기존 회원은 로그인할 수 있습니다.');
    // 운영자는 처음부터 편집 권한을 갖는다(공용 문제를 만들어 온 계정)
    const versions = { terms: TERMS_VERSION, privacy: PRIVACY_VERSION };
    const opts = { editor: isOwner(p.profile.email) };
    // 임시 계정으로 쓰다 가입하면 그 계정을 그대로 정식 계정으로 바꿔 기록을 이어 쓴다
    const temp = await temporaryUser(c);
    const upgraded = temp ? await users.upgradeTemporary(temp.user.id, p.profile, versions, opts, new Date(now())) : null;
    if (temp) await sessions.revoke(temp.session.id);
    const user = upgraded ?? (await users.create(p.profile, versions, opts));
    await claimIfOwner(user.id, p.profile.email);
    deleteCookie(c, SIGNUP_COOKIE, flowCookie);
    const s = await startSession(c, user.id);
    log.info(`[auth] 가입 user=${user.id}${upgraded ? ' (임시 계정에서 전환)' : ''}`);
    return ok(c, Session, await sessionBody({ expiresAt: s.expiresAt, userId: user.id }));
  });

  app.post('/api/auth/signup/cancel', async (c) => {
    deleteCookie(c, SIGNUP_COOKIE, flowCookie);
    return c.json({ data: { cancelled: true } });
  });

  // 임시 계정은 로그인마다 새로 만들고 개인 데이터는 보존한다.
  app.post('/api/auth/temporary', async (c) => {
    const blocked = await authLimited(c);
    if (blocked) return blocked;
    if (!c.req.header('content-type')?.toLowerCase().startsWith('application/json') || !(await readJson(c, z.object({}))))
      return fail(c, 400, 'invalid_request', '요청을 확인해 주세요.');
    if (!await signupSettings.enabled()) return fail(c, 403, 'signup_closed', '신규 가입이 중지되어 있습니다.');
    const id = crypto.randomUUID();
    const adjectives = ['말랑한', '포근한', '반짝이는', '따뜻한', '씩씩한', '수줍은', '발랄한', '졸린', '행복한', '상냥한'];
    const nouns = ['구름', '토끼', '다람쥐', '고양이', '햄스터', '펭귄', '오리', '곰', '별', '병아리'];
    const name = `${adjectives[randomInt(adjectives.length)]} ${nouns[randomInt(nouns.length)]}`;
    const user = await users.create({ sub: `temporary:${id}`, email: `${id}@${TEMPORARY_EMAIL_DOMAIN}`, name, picture: '' },
      { terms: 'temporary', privacy: 'temporary' }, {}, new Date(now()));
    const s = await startSession(c, user.id, true);
    return ok(c, Session, await sessionBody({ expiresAt: s.expiresAt, userId: user.id }));
  });

  // ─── 자동화 테스트 전용 로그인(테스트 환경만, 운영에서는 경로가 없다) ───
  // Google 왕복 없이 원하는 계정(편집 권한 포함)으로 세션을 만든다. 약관 동의는 현재 버전으로 기록한다.
  if (config.testAuthToken) {
    const token = config.testAuthToken;
    log.warn('[test] 테스트 전용 로그인이 켜져 있습니다(테스트 환경 전용).');
    app.post('/api/test/session', async (c) => {
      if (!(await passwordMatches(token, c.req.header('x-test-auth') ?? ''))) return fail(c, 401, 'unauthorized', '테스트 토큰이 올바르지 않습니다.');
      const body = await readJson(c, TestSessionRequest);
      if (!body) return fail(c, 400, 'invalid_request', 'email이 필요합니다.');
      const profile: GoogleProfile = { sub: `test:${body.email}`, email: body.email, name: body.name ?? body.email.split('@')[0]!, picture: '' };
      const user = await users.byGoogleSub(profile.sub) ?? await users.create(profile, { terms: TERMS_VERSION, privacy: PRIVACY_VERSION }, { editor: body.editor });
      if (body.editor !== undefined && user.editor !== body.editor) await users.setEditor(user.id, body.editor);
      const s = await startSession(c, user.id);
      return ok(c, Session, await sessionBody({ expiresAt: s.expiresAt, userId: user.id }));
    });
  }

  app.get('/api/auth/session', async (c) => ok(c, Session, await sessionBody(await readSession(c))));

  app.post('/api/auth/logout', async (c) => {
    const s = await readSession(c);
    if (s) await sessions.revoke(s.id);
    deleteCookie(c, SESSION_COOKIE, sessionCookie);
    deleteCookie(c, LEGACY_SESSION_COOKIE, sessionCookie);
    return ok(c, Session, await sessionBody(null));
  });

  // ─── 관리자 모드(마스터 비밀번호) ───
  const adminCookie = { path: '/api/admin', httpOnly: true, secure: config.secureCookie, sameSite: 'Strict' as const };

  /** 서명한 쿠키에 만료 시각만 담는다. 만료되면 다시 비밀번호를 넣는다. */
  const readAdmin = async (c: Context) => {
    const v = await getSignedCookie(c, config.sessionSecret, ADMIN_COOKIE);
    const exp = v ? Number(v) : 0;
    return exp > now() ? exp : null;
  };

  app.post('/api/admin/login', async (c) => {
    const retry = (await adminLimit.hit(clientIp(c), now())) || (await adminGlobalLimit.hit('all', now()));
    if (retry) {
      c.header('Retry-After', String(retry));
      return fail(c, 429, 'rate_limited', '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
    }
    if (!config.adminPassword) return fail(c, 503, 'admin_not_configured', '관리자 비밀번호(ACCESS_PASSWORD)가 설정되지 않았습니다.');
    const body = await readJson(c, AdminLogin);
    if (!body) return fail(c, 400, 'invalid_request', '비밀번호가 필요합니다.');
    if (!(await passwordMatches(config.adminPassword, body.password))) {
      log.warn(`[admin] 비밀번호 불일치 ip=${clientIp(c)}`);
      return fail(c, 401, 'invalid_password', '비밀번호가 올바르지 않습니다.');
    }
    const exp = now() + ADMIN_TTL_MS;
    await setSignedCookie(c, ADMIN_COOKIE, String(exp), config.sessionSecret, { ...adminCookie, expires: new Date(exp), maxAge: ADMIN_TTL_MS / 1000 });
    log.info(`[admin] 관리자 모드 진입 ip=${clientIp(c)}`);
    return ok(c, AdminSession, { authenticated: true, expiresAt: new Date(exp).toISOString() });
  });

  app.get('/api/admin/session', async (c) => {
    const exp = await readAdmin(c);
    return ok(c, AdminSession, { authenticated: !!exp, expiresAt: exp ? new Date(exp).toISOString() : null });
  });

  app.post('/api/admin/logout', async (c) => {
    deleteCookie(c, ADMIN_COOKIE, adminCookie);
    return ok(c, AdminSession, { authenticated: false, expiresAt: null });
  });

  app.use('/api/admin/*', async (c, next) => {
    const p = c.req.path;
    if (p === '/api/admin/login' || p === '/api/admin/session' || p === '/api/admin/logout') return next();
    if (!(await readAdmin(c))) return fail(c, 401, 'admin_required', '관리자 모드 비밀번호가 필요합니다.');
    return next();
  });

  // ─── 일일 미니 문제 은행: 관리자 화면과 에이전트(MCP)가 같은 길로 만든다 ───
  const toProblemInput = (p: DailyProblemData): ProblemInput => ({
    title: p.title,
    folderId: null,
    description: p.description,
    mode: p.mode,
    params: p.params,
    timeLimitMs: p.timeLimitMs,
    cases: p.cases,
    language: p.referenceSolution.language,
    code: p.starterCode,
    starterCode: p.starterCode,
    myCases: [],
    memo: '',
    lastSubmission: null,
  });

  /** 기준 풀이로 예제와 채점 케이스를 모두 채점한다. 제출 기록은 남기지 않는다(결과 콜백은 모르는 id라 무시된다) */
  const verifyDaily = async (p: DailyProblemData): Promise<DailyVerifyResult> => {
    const id = `verify-${crypto.randomUUID()}`;
    let s: JudgeStatus;
    try {
      s = await judge.submit({ id, kind: 'submit', language: p.referenceSolution.language, mode: p.mode, code: p.referenceSolution.code, cases: p.cases, testsetHash: null, timeLimitMs: p.timeLimitMs }, 25_000);
      if (!isTerminal(s.status)) s = (await judge.status(id, 25_000)) ?? s;
    } catch (e) {
      return { ok: false, score: null, failures: [], error: e instanceof JudgeError ? e.message : '채점 서버에 닿지 않았어요.' };
    }
    if (!isTerminal(s.status)) return { ok: false, score: null, failures: [], error: '채점이 끝나지 않았어요. 잠시 뒤 다시 시도해 주세요.' };
    const expected = new Map(p.cases.map((x) => [x.id, x.expected]));
    const cut = (v: string, n = 500) => v.slice(0, n);
    const failures = !s.result
      ? []
      : !s.result.compile.ok
        ? [{ id: 'compile', status: 'error', expected: '', actual: null, stderr: cut(s.result.compile.output, 1500) }]
        : s.result.results.filter((r) => r.status !== 'pass').slice(0, 10).map((r) => ({ id: r.id, status: r.status, expected: cut(expected.get(r.id) ?? ''), actual: r.actual === null ? null : cut(r.actual), stderr: cut(r.stderr) }));
    return { ok: s.score === 100, score: s.score, failures, error: s.error };
  };

  /** 검증을 통과해야 저장한다. 채점 케이스는 judge 테스트셋으로, 문제와 은행 행은 한 번에 쓴다 */
  const saveDaily = async (id: string | null, p: DailyProblemData, source: string): Promise<DailySaveResult> => {
    if (id && !(await daily.isBankProblem(id))) return { saved: false, id, verify: { ok: false, score: null, failures: [], error: '없는 문제예요.' } };
    const verify = await verifyDaily(p);
    if (!verify.ok) return { saved: false, id, verify };
    const hiddenRef = await judge.putTestset(p.cases.filter((x) => x.hidden));
    const meta = { topic: p.topic, level: p.level, hint: p.hint, status: p.status };
    if (id) {
      await problems.updateShared(id, toProblemInput(p), hiddenRef);
      await daily.updateBank(id, meta, now());
      return { saved: true, id, verify };
    }
    const created = await problems.createShared(toProblemInput(p), hiddenRef, (newId) => [daily.addToBankStmt(newId, { ...meta, source }, now())]);
    return { saved: true, id: created, verify };
  };

  /** 문제은행 도구 하나를 실행한다(MCP 도구와 같은 이름·입력) */
  const bankTool = async (tool: DailyBankToolName, args: unknown, source: string): Promise<{ data: unknown } | { error: string }> => {
    const parsed = DailyBankTools[tool].input.safeParse(args ?? {});
    if (!parsed.success) return { error: z.prettifyError(parsed.error) };
    const a = parsed.data as Record<string, unknown>;
    switch (tool) {
      case 'bank_guide':
        return { data: { guide: DAILY_AUTHOR_GUIDE, workflow: dailyBatchTask(), topics: DAILY_TOPICS } };
      case 'bank_overview': {
        // 0인 칸도 보여 준다(에이전트가 빈 칸을 따로 추측하지 않게)
        const have = await daily.bankCells();
        const cells = DAILY_TOPICS.flatMap((topic) => [1, 2, 3, 4, 5].map((level) => have.find((c) => c.topic === topic && c.level === level) ?? { topic, level, ready: 0, draft: 0 }));
        const least = Math.min(...cells.map((c) => c.ready));
        return { data: { cells, emptiest: cells.filter((c) => c.ready === least).map(({ topic, level }) => ({ topic, level })), totalReady: cells.reduce((n, c) => n + c.ready, 0) } };
      }
      case 'list_problems':
        return { data: await daily.listProblems(a as { topic?: string; status?: string; limit: number }) };
      case 'get_problem': {
        const p = await daily.problem(a.id as string);
        return p ? { data: p } : { error: '없는 문제예요.' };
      }
      case 'verify_problem':
        return { data: await verifyDaily(a as DailyProblemData) };
      case 'create_problem':
        return { data: await saveDaily(null, a as DailyProblemData, source) };
      case 'update_problem':
        return { data: await saveDaily(a.id as string, a.problem as DailyProblemData, source) };
      case 'set_status':
        return (await daily.setStatus(a.id as string, a.status as DailyProblemStatus, now())) ? { data: { updated: true } } : { error: '없는 문제예요.' };
    }
  };

  // ─── 일일 메일 관리 ───
  const mailFailed = (c: Context, e: unknown) => {
    log.error('[daily] 관리자 발송 실패', e);
    return fail(c, 502, 'mail_failed', e instanceof MailSendError ? `메일을 보내지 못했어요(${e.message}).` : '메일을 보내지 못했어요.');
  };

  app.get('/api/admin/daily', async (c) => ok(c, DailyAdminOverview, await daily.overview(dailyConfig, now())));

  app.put('/api/admin/daily/pause', async (c) => {
    const input = await readJson(c, DailyPauseInput);
    if (!input) return fail(c, 400, 'invalid_request', '요청을 확인해 주세요.');
    await daily.setPaused(input.paused);
    return ok(c, DailyAdminOverview, await daily.overview(dailyConfig, now()));
  });

  app.delete('/api/admin/daily/subscribers/:id', async (c) => {
    if (!(await daily.remove(c.req.param('id')))) return fail(c, 404, 'not_found', '구독자를 찾을 수 없어요.');
    return ok(c, DailyAdminOverview, await daily.overview(dailyConfig, now()));
  });

  app.get('/api/admin/daily/problems', async (c) => {
    const topic = c.req.query('topic') || undefined;
    const status = c.req.query('status') || undefined;
    return ok(c, z.array(DailyProblemSummary), await daily.listProblems({ topic, status, limit: 200 }));
  });

  app.get('/api/admin/daily/problems/:id', async (c) => {
    const p = await daily.problem(c.req.param('id'));
    return p ? ok(c, DailyProblemDetail, p) : fail(c, 404, 'not_found', '없는 문제예요.');
  });

  app.post('/api/admin/daily/problems', async (c) => {
    const input = await readJson(c, DailyProblemInput);
    if (!input) return fail(c, 400, 'invalid_request', '문제 형식을 확인해 주세요.');
    return ok(c, DailySaveResult, await saveDaily(null, input, 'admin'));
  });

  app.put('/api/admin/daily/problems/:id', async (c) => {
    const input = await readJson(c, DailyProblemInput);
    if (!input) return fail(c, 400, 'invalid_request', '문제 형식을 확인해 주세요.');
    return ok(c, DailySaveResult, await saveDaily(c.req.param('id'), input, 'admin'));
  });

  app.put('/api/admin/daily/problems/:id/status', async (c) => {
    const input = await readJson(c, z.object({ status: DailyProblemStatus }));
    if (!input) return fail(c, 400, 'invalid_request', '상태를 확인해 주세요.');
    if (!(await daily.setStatus(c.req.param('id'), input.status, now()))) return fail(c, 404, 'not_found', '없는 문제예요.');
    return ok(c, DailyAdminOverview, await daily.overview(dailyConfig, now()));
  });

  // 일괄 작업: 경로를 /problems/:id와 겹치지 않게 따로 둔다
  app.put('/api/admin/daily/problems-bulk/status', async (c) => {
    const input = await readJson(c, DailyBulkStatusInput);
    if (!input) return fail(c, 400, 'invalid_request', '고른 문제와 상태를 확인해 주세요.');
    return ok(c, DailyBulkResult, await daily.setStatusMany([...new Set(input.ids)], input.status, now()));
  });

  app.post('/api/admin/daily/problems-bulk/delete', async (c) => {
    const input = await readJson(c, DailyBulkInput);
    if (!input) return fail(c, 400, 'invalid_request', '고른 문제를 확인해 주세요.');
    return ok(c, DailyBulkResult, await daily.deleteMany([...new Set(input.ids)]));
  });

  app.delete('/api/admin/daily/problems/:id', async (c) => {
    if (!(await daily.deleteProblem(c.req.param('id')))) return fail(c, 409, 'problem_locked', '없는 문제이거나 이미 받은 사람이 있어요. 받은 문제는 그만 보내기(retired)로 바꿔 주세요.');
    return ok(c, DailyAdminOverview, await daily.overview(dailyConfig, now()));
  });

  // 시험 발송: 지정한 주소로만 보내고 발송 기록을 남기지 않는다
  app.post('/api/admin/daily/problems/:id/test', async (c) => {
    if (!dailyConfig || !mailSender) return fail(c, 503, 'daily_unavailable', '발송 설정이 없어요.');
    const input = await readJson(c, DailyTestInput);
    const problem = await daily.mailProblem(c.req.param('id'));
    if (!input || !problem) return fail(c, 400, 'invalid_request', '문제와 주소를 확인해 주세요.');
    const date = kstDate(now());
    const mails = input.emails.map((to) => problemMail(problem, { from: dailyConfig.from, to: normalizeEmail(to), webOrigin: config.webOrigin, date, test: true }));
    try {
      await mailSender.sendBatch(mails, `daily-test-${crypto.randomUUID()}`);
    } catch (e) {
      return mailFailed(c, e);
    }
    return ok(c, DailySendResult, { outcome: 'test', sent: mails.length, failed: 0, remaining: 0 });
  });

  // 지금 보내기: cron을 기다리지 않고 오늘 문제를 한 묶음 보낸다. 실패 건도 다시 시도한다
  app.post('/api/admin/daily/send', async (c) => {
    if (!dailyConfig || !mailSender) return fail(c, 503, 'daily_unavailable', '발송 설정이 없어요.');
    const date = kstDate(now());
    await daily.retryFailed(date);
    return ok(c, DailySendResult, await runDailyTick({ sql, sender: mailSender, from: dailyConfig.from, webOrigin: config.webOrigin, now: now(), date }));
  });

  app.get('/api/admin/users', async (c) => ok(c, z.array(AdminUser), await users.list()));

  app.get('/api/admin/users/:id', async (c) => {
    const d = await users.detail(c.req.param('id'));
    return d ? ok(c, AdminUserDetail, d) : fail(c, 404, 'not_found', '없는 사용자입니다.');
  });

  /** 편집 권한 주기·회수 */
  app.put('/api/admin/users/:id/role', async (c) => {
    const body = await readJson(c, RoleInput);
    if (!body) return fail(c, 400, 'invalid_request', 'editor 값이 필요합니다.');
    if (!await users.setEditor(c.req.param('id'), body.editor)) return fail(c, 404, 'not_found', '없는 사용자입니다.');
    log.info(`[admin] 편집 권한 ${body.editor ? '부여' : '회수'} user=${c.req.param('id')}`);
    return ok(c, AdminUserDetail, (await users.detail(c.req.param('id')))!);
  });

  /** 사용자 삭제: 계정과 작성 코드·컬렉션·제출 기록·세션을 모두 지운다(공용 문제는 남는다) */
  app.delete('/api/admin/users/:id', async (c) => {
    if (!await users.delete(c.req.param('id'))) return fail(c, 404, 'not_found', '없는 사용자입니다.');
    log.info(`[admin] 사용자 삭제 user=${c.req.param('id')}`);
    return c.json({ data: { deleted: true } });
  });

  app.get('/api/admin/signup-settings', async (c) => ok(c, SignupSettings, { signupEnabled: await signupSettings.enabled() }));

  app.put('/api/admin/signup-settings', async (c) => {
    const body = await readJson(c, SignupSettings);
    if (!body) return fail(c, 400, 'invalid_request', 'signupEnabled 값이 필요합니다.');
    await signupSettings.setEnabled(body.signupEnabled);
    log.info(`[admin] 신규 가입 ${body.signupEnabled ? '허용' : '중지'}`);
    return ok(c, SignupSettings, { signupEnabled: await signupSettings.enabled() });
  });

  /** 컬렉션 이름·설명 바꾸기(마스터, 스크립트용). 이름의 '/'는 계층 */
  app.put('/api/admin/collections/:id', async (c) => {
    const body = await readJson(c, CollectionInput);
    if (!body) return fail(c, 400, 'invalid_request', '컬렉션 이름이 필요합니다.');
    const col = await collections.update(c.req.param('id'), body);
    if (!col) return fail(c, 404, 'not_found', '없는 컬렉션입니다.');
    log.info(`[admin] 컬렉션 이름 변경 ${col.id}`);
    return ok(c, Collection, col);
  });

  /** 문제의 시작 코드 교체(스크립트용) */
  app.put('/api/admin/problems/:id/starter', async (c) => {
    const body = await readJson(c, CodeSet);
    if (!body) return fail(c, 400, 'invalid_request', 'java·python 시작 코드가 필요합니다.');
    return await problems.setStarter(c.req.param('id'), body) ? c.json({ data: { updated: true } }) : fail(c, 404, 'not_found', '없는 문제입니다.');
  });

  // ─── 카탈로그(공용 문제 데이터, 로그인과 무관): Worker가 R2가 없을 때 여기서 읽어 엣지에 캐시한다 ───
  /** 같은 순간의 요청이 몰려도 한 번만 만든다(1초, 공용 데이터를 바꾸면 바로 버린다) */
  const currentCatalog = () => {
    if (!built || now() - built.at > 1000) built = { at: now(), cat: catalogSource().then(buildCatalog) };
    return built.cat;
  };
  app.get('/api/catalog/index', async (c) => {
    const cat = await currentCatalog();
    c.header('ETag', `"${cat.indexVersion}"`);
    return ok(c, CatalogIndex, cat.index);
  });
  /** 목록의 version을 만든 그 바이트를 그대로 준다(다시 직렬화하면 키 순서가 달라져 Worker의 해시 검사에 걸린다) */
  app.get('/api/catalog/problems/:id', async (c) => {
    const d = (await currentCatalog()).details.find((x) => x.id === c.req.param('id'));
    if (!d) return fail(c, 404, 'not_found', '없는 문제입니다.');
    c.header('ETag', `"${d.version}"`);
    c.header('Content-Type', 'application/json; charset=utf-8');
    return c.body(d.json);
  });

  // ─── 이하 Google 로그인 필요. 단 문제·폴더·실행 환경 조회(GET)는 비회원도 된다(작성 코드 등은 비어 있다). ───
  const guestReadable = (method: string, p: string) =>
    method === 'GET' && (p === '/api/runtime' || p === '/api/problems' || p === '/api/folders' || p === '/api/collections' || /^\/api\/problems\/[^/]+$/.test(p));

  app.use('/api/*', async (c, next) => {
    const p = c.req.path;
    if (p === '/api/health' || p.startsWith('/api/auth/') || p.startsWith('/api/public/') || p.startsWith('/api/catalog/') || p.startsWith('/api/internal/') || p.startsWith('/api/admin/') || p.startsWith('/api/test/')) return next();
    const s = await readSession(c);
    const u = s ? await users.byId(s.userId) : null;
    if (!s || !u) {
      if (!guestReadable(c.req.method, p)) return fail(c, 401, 'unauthorized', '로그인이 필요합니다.');
      (c as unknown as Context<GuestEnv>).set('userId', null);
      c.set('editor', false);
      return next();
    }
    c.set('userId', u.id);
    c.set('editor', u.editor);
    return next();
  });

  /** 비회원도 열 수 있는 조회 경로에서 쓰는 사용자 id(비회원이면 null) */
  const viewer = (c: Context<Env>) => (c as unknown as Context<GuestEnv>).get('userId');

  /** 편집 권한이 없으면 403 */
  const editorOnly = async (c: Context<Env>, next: () => Promise<void>) => {
    if (!c.get('editor')) return fail(c, 403, 'editor_required', '편집 권한이 필요합니다.');
    return next();
  };

  // 실행 환경: runner 중 하나라도 살아 있으면 up
  app.get('/api/runtime', async (c) => ok(c, Runtime, await judge.runtime()));

  /** 예전 형식: 문제 입력의 cases에 hidden 케이스가 있으면 judge에 테스트셋으로 저장한다(편집 권한자만) */
  const inlineHidden = async (cases: TestCase[] | undefined, editor: boolean) => {
    const hidden = cases?.filter((x) => x.hidden) ?? [];
    return editor && hidden.length ? await judge.putTestset(hidden) : undefined;
  };

  // ─── 내 풀이 상태(사용자 데이터, pahidc SQLite). 웹이 카탈로그와 합친다 ───
  // ─── 일일 메일: 내 인박스·수신 설정 ───
  const dailyUser = async (c: Context<Env>) => (await users.byId(c.get('userId')))!;

  app.get('/api/me/daily/settings', async (c) => ok(c, DailySettings, await daily.settings(await dailyUser(c), dailyConfig)));

  app.put('/api/me/daily/settings', async (c) => {
    const input = await readJson(c, DailySettingsInput);
    if (!input) return fail(c, 400, 'invalid_request', '수신 설정을 확인해 주세요.');
    const user = await dailyUser(c);
    const result = await daily.saveSettings(user, input, dailyConfig, now());
    if (result === 'temporary') return fail(c, 403, 'daily_mail_temporary', '임시 계정은 인박스로만 받을 수 있어요. 메일로 받으려면 Google 계정으로 가입해 주세요.');
    if (result === 'full') return fail(c, 409, 'daily_full', '메일 구독 인원이 다 찼어요. 인박스로는 계속 받을 수 있어요.');
    if (result === 'blocked') return fail(c, 409, 'daily_mail_blocked', '반송이나 스팸 신고가 있었던 주소라 메일을 보낼 수 없어요. 인박스로는 계속 받을 수 있어요.');
    if (input.subscribed && (await daily.firstTime(user.id))) {
      // 처음 구독한 날은 다음 아침을 기다리지 않고 그날 문제를 바로 준다. 메일이 실패해도 구독과 인박스는 유지한다
      const sent = input.mail && dailyConfig && mailSender
        ? await sendFirstProblem({ sql, sender: mailSender, from: dailyConfig.from, webOrigin: config.webOrigin, now: now(), userId: user.id }).catch((e) => {
            log.error('[daily] 첫 문제 발송 실패', e);
            return false;
          })
        : false;
      if (!sent) await daily.ensurePick(user.id, user.id, kstDate(now()), now());
    }
    return ok(c, DailySettings, await daily.settings(user, dailyConfig));
  });

  app.get('/api/me/daily/inbox', async (c) => ok(c, DailyInbox, await daily.inbox(c.get('userId'), now())));

  app.post('/api/me/daily/inbox/:date/read', async (c) => {
    await daily.markRead(c.get('userId'), c.req.param('date'), now());
    return ok(c, DailyInbox, await daily.inbox(c.get('userId'), now()));
  });

  app.get('/api/me/problems', async (c) => ok(c, z.array(MyProblemSummary), await problems.mySummaries(c.get('userId'))));
  app.get('/api/me/problems/:id', async (c) => {
    const st = await problems.myState(c.req.param('id'), c.get('userId'));
    return st ? ok(c, MyProblemState, st) : fail(c, 404, 'not_found', '없는 문제입니다.');
  });

  // ─── 문제 가져오기(#242): 외부 문제를 그 사용자만 보는 비공개 문제로. 카탈로그·R2·컬렉션에는 올리지 않는다 ───
  app.get('/api/me/imports', async (c) => ok(c, z.array(OwnedProblemSummary), await problems.ownedSummaries(c.get('userId'))));

  /** 내가 가져온 문제의 내용(카탈로그 대신). 남의 문제·공용 문제는 404 */
  app.get('/api/me/imports/:id', async (c) => {
    const p = await problems.catalogProblem(c.req.param('id'), c.get('userId'));
    return p?.owned ? ok(c, CatalogProblem, p) : fail(c, 404, 'not_found', '없는 문제입니다.');
  });

  /** 가져오기를 쓸 수 있는 계정인지(임시 계정은 해석 비용 때문에 막는다) */
  const importBlocked = async (c: Context<Env>) => {
    if (!importer) return fail(c, 503, 'import_disabled', '문제 가져오기를 쓸 수 없어요.');
    const user = await users.byId(c.get('userId'));
    if (!user || isTemporaryEmail(user.email)) return fail(c, 403, 'import_temporary', '문제 가져오기는 Google 계정으로 가입한 뒤 쓸 수 있어요.');
    if ((await problems.ownedCount(user.id)) >= MAX_OWNED_PROBLEMS) return fail(c, 409, 'import_full', `가져온 문제는 ${MAX_OWNED_PROBLEMS}개까지 둘 수 있어요. 안 쓰는 문제를 지워 주세요.`);
    return null;
  };

  /** 링크·본문을 해석해 초안을 돌려준다(저장하지 않는다) */
  app.post('/api/me/imports/parse', async (c) => {
    const blocked = await importBlocked(c);
    if (blocked) return blocked;
    const body = await readJson(c, ImportRequest);
    if (!body) return fail(c, 400, 'invalid_request', '문제 링크나 본문을 넣어 주세요.');
    const retry = (await importLimit.hit(c.get('userId'), now())) || (await importDayLimit.hit(c.get('userId'), now()));
    if (retry) {
      c.header('Retry-After', String(retry));
      return fail(c, 429, 'rate_limited', '가져오기를 너무 자주 했어요. 잠시 후 다시 시도해 주세요.');
    }
    return ok(c, ImportDraft, await importer!.parse(body));
  });

  /** 미리 본 초안을 내 비공개 문제로 저장한다 */
  app.post('/api/me/imports', async (c) => {
    const blocked = await importBlocked(c);
    if (blocked) return blocked;
    const draft = await readJson(c, ImportDraft);
    if (!draft) return fail(c, 400, 'invalid_request', '문제 형식이 올바르지 않아요.');
    return ok(c, Problem, await problems.createImported(draft, c.get('userId'), 'private', new Date(now())));
  });

  // ─── 문제(공용) + 내 풀이 상태 (예전 웹 호환: 합친 결과를 한 번에) ───
  app.get('/api/problems', async (c) => ok(c, z.array(ProblemSummary), await problems.list(viewer(c))));

  app.put('/api/problems/:id/bookmark', async (c) => {
    const user = await users.byId(c.get('userId'));
    if (!user || c.req.header('x-draft-owner') !== user.email)
      return fail(c, 409, 'draft_owner_mismatch', '계정이 변경되어 저장하지 못했어요. 다시 로그인해 주세요.');
    const body = await readJson(c, Bookmark);
    if (!body) return fail(c, 400, 'invalid_request', '북마크 상태가 올바르지 않습니다.');
    if (!await problems.setBookmark(c.req.param('id'), c.get('userId'), body.bookmarked)) return fail(c, 404, 'not_found', '없는 문제입니다.');
    return ok(c, Bookmark, body);
  });

  // 새 공용 문제를 만든다. 개인 원본의 소유권이나 풀이 기록은 바꾸지 않는다.
  app.post('/api/problems/import', editorOnly, async (c) => {
    const user = await users.byId(c.get('userId'));
    if (!user || !isOwner(user.email)) return fail(c, 403, 'owner_required', '운영자만 전체 문제로 등록할 수 있어요.');
    if (c.req.header('x-draft-owner') !== user.email) return fail(c, 409, 'draft_owner_mismatch', '계정이 변경됐어요. 다시 로그인해 주세요.');
    const input = await readJson(c, PublishImport);
    if (!input) return fail(c, 400, 'invalid_request', '등록할 문제를 확인해 주세요.');
    if ('draft' in input) return ok(c, Problem, await problems.createImported(input.draft, user.id, 'public', new Date(now())));
    const original = await problems.catalogProblem(input.ownedId, user.id);
    if (!original?.owned || !original.source) return fail(c, 404, 'not_found', '없는 문제입니다.');
    return ok(c, Problem, await problems.createImported({ ...original, source: original.source }, user.id, 'public', new Date(now())));
  });

  app.post('/api/problems', editorOnly, async (c) => {
    const body = await readJson(c, ProblemInput);
    if (!body) return fail(c, 400, 'invalid_request', '문제 형식이 올바르지 않습니다.');
    return ok(c, Problem, await problems.create(body, c.get('userId'), await inlineHidden(body.cases, true)));
  });

  app.get('/api/problems/:id', async (c) => {
    const p = await problems.get(c.req.param('id'), viewer(c));
    return p ? ok(c, Problem, p) : fail(c, 404, 'not_found', '없는 문제입니다.');
  });

  /** 자동 저장: 내 코드·케이스·메모는 누구나, 문제 내용은 편집 권한이 있을 때만 반영된다 */
  app.put('/api/problems/:id', async (c) => {
    const body = await readJson(c, ProblemInput);
    if (!body) return fail(c, 400, 'invalid_request', '문제 형식이 올바르지 않습니다.');
    const p = await problems.update(c.req.param('id'), body, c.get('userId'), c.get('editor'), await inlineHidden(body.cases, c.get('editor')));
    return p ? ok(c, Problem, p) : fail(c, 404, 'not_found', '없는 문제입니다.');
  });

  app.patch('/api/problems/:id', async (c) => {
    // 다른 탭에서 계정이 바뀌어도 이전 계정의 초안을 저장하지 않는다.
    const user = await users.byId(c.get('userId'));
    if (!user || c.req.header('x-draft-owner') !== user.email)
      return fail(c, 409, 'draft_owner_mismatch', '계정이 변경되어 동기화를 중지했어요. 다시 로그인해 주세요.');
    const body = await readJson(c, ProblemPatch);
    if (!body) return fail(c, 400, 'invalid_request', '변경 내용의 형식이 올바르지 않습니다.');
    const p = await problems.patch(c.req.param('id'), body, c.get('userId'), c.get('editor'), await inlineHidden(body.cases, c.get('editor')));
    return p ? ok(c, Problem, p) : fail(c, 404, 'not_found', '없는 문제입니다.');
  });

  /** 내가 가져온 문제는 주인이, 공용 문제는 편집 권한자가 지운다 */
  app.delete('/api/problems/:id', async (c) => {
    const id = c.req.param('id');
    if ((await problems.ownerOf(id)) === c.get('userId')) return (await problems.deleteOwned(id, c.get('userId'))) ? c.json({ data: { deleted: true } }) : fail(c, 404, 'not_found', '없는 문제입니다.');
    if (!c.get('editor')) return fail(c, 403, 'editor_required', '편집 권한이 필요합니다.');
    return (await problems.delete(id)) ? c.json({ data: { deleted: true } }) : fail(c, 404, 'not_found', '없는 문제입니다.');
  });

  // ─── 폴더(사용자별 개인 정리, 비회원은 기본 폴더를 본다) ───
  app.get('/api/folders', async (c) => ok(c, z.array(Folder), await folders.list(viewer(c))));

  app.post('/api/folders', async (c) => {
    const body = await readJson(c, FolderInput);
    if (!body) return fail(c, 400, 'invalid_request', '폴더 이름이 필요합니다.');
    return ok(c, Folder, await folders.create(body.name, c.get('userId')));
  });

  app.put('/api/folders/:id', async (c) => {
    const body = await readJson(c, FolderInput);
    if (!body) return fail(c, 400, 'invalid_request', '폴더 이름이 필요합니다.');
    const f = await folders.rename(c.req.param('id'), body.name, c.get('userId'));
    return f ? ok(c, Folder, f) : fail(c, 404, 'not_found', '없는 폴더입니다.');
  });

  app.delete('/api/folders/:id', async (c) =>
    await folders.delete(c.req.param('id'), c.get('userId')) ? c.json({ data: { deleted: true } }) : fail(c, 404, 'not_found', '없는 폴더입니다.'),
  );

  // ─── 컬렉션(공용, 편집 권한자만 바꾼다. 이름의 '/'는 계층) ───
  app.get('/api/collections', async (c) => ok(c, z.array(Collection), await collections.list()));

  app.post('/api/collections', editorOnly, async (c) => {
    const body = await readJson(c, CollectionInput);
    if (!body) return fail(c, 400, 'invalid_request', '컬렉션 이름이 필요합니다.');
    return ok(c, Collection, await collections.create(body));
  });

  app.put('/api/collections/:id', editorOnly, async (c) => {
    const body = await readJson(c, CollectionInput);
    if (!body) return fail(c, 400, 'invalid_request', '컬렉션 이름이 필요합니다.');
    const col = await collections.update(c.req.param('id')!, body);
    return col ? ok(c, Collection, col) : fail(c, 404, 'not_found', '없는 컬렉션입니다.');
  });

  app.put('/api/collections/:id/items', editorOnly, async (c) => {
    const body = await readJson(c, CollectionItemsInput);
    if (!body) return fail(c, 400, 'invalid_request', 'problemIds 배열이 필요합니다.');
    const col = await collections.setItems(c.req.param('id')!, body.problemIds);
    return col ? ok(c, Collection, col) : fail(c, 404, 'not_found', '없는 컬렉션입니다.');
  });

  app.delete('/api/collections/:id', editorOnly, async (c) =>
    await collections.delete(c.req.param('id')!) ? c.json({ data: { deleted: true } }) : fail(c, 404, 'not_found', '없는 컬렉션입니다.'),
  );

  // ─── 풀이 시간(사용자별) ───
  app.put('/api/problems/:id/timer', async (c) => {
    const body = await readJson(c, ProblemTimer);
    if (!body) return fail(c, 400, 'invalid_request', '풀이 시간 형식이 올바르지 않습니다.');
    const t = await problems.setTimer(c.req.param('id'), body, c.get('userId'));
    return t ? ok(c, ProblemTimer, t) : fail(c, 404, 'not_found', '없는 문제입니다.');
  });

  // ─── 히든 테스트셋(공용 채점 케이스): 편집 권한자만 보고 고친다 ───
  // 히든 테스트셋은 수 MB라 Worker(CPU 10ms)에서 해석하지 않는다. 권한만 확인하고 judge와 본문을 그대로 주고받는다(검사·저장은 judge).
  const jsonBody = (body: BodyInit | null) => new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8' } });

  app.get('/api/problems/:id/hidden', editorOnly, async (c) => {
    const ref = await problems.hiddenRef(c.req.param('id')!, c.get('userId'));
    if (ref === false) return fail(c, 404, 'not_found', '없는 문제입니다.');
    const res = ref ? await judge.testsetStream(ref.hash) : null;
    return res ? jsonBody(res.body) : ok(c, HiddenCases, { cases: [] });
  });

  app.put('/api/problems/:id/hidden', editorOnly, async (c) => {
    if ((await problems.hiddenRef(c.req.param('id')!, c.get('userId'))) === false) return fail(c, 404, 'not_found', '없는 문제입니다.');
    const body = c.req.raw.body;
    if (!body) return fail(c, 400, 'invalid_request', '히든 케이스 형식이 올바르지 않습니다.');
    const { ref, response } = await judge.putTestsetStream(body);
    await problems.setHidden(c.req.param('id')!, ref, c.get('userId'));
    return jsonBody(response.body);
  });

  // ─── 제출: 기록은 여기, 실행은 judge ───
  /** judge가 알려 준 상태를 기록하고, 채점이 처음 끝났으면 그 사용자의 마지막 제출을 갱신한다 */
  const record = async (s: JudgeStatus): Promise<Submission | null> => {
    const applied = await submissions.apply(s);
    if (!applied) return null;
    const sub = applied.submission;
    if (applied.finished && sub.kind === 'submit' && sub.status === 'done' && sub.result && sub.problemId && applied.userId)
      await problems.setLastSubmission(sub.problemId, applied.userId, lastSubmissionOf(sub.result, sub.caseIds.length, sub.language, sub.finishedAt ?? new Date(now()).toISOString()));
    return sub;
  };

  /**
   * 받아들이기 제어(0011 6장). 같은 내용이 이미 대기·실행 중이면 그 제출을 돌려주고, 코드 실행은 사용자당 RUN_ACTIVE건을 넘으면
   * 가장 오래된 실행을 중지하며(고쳐서 다시 실행하는 흐름), 제출은 SUBMIT_ACTIVE건을 넘으면 거절한다.
   */
  const admit = async (userId: string, req: SubmissionRequest, wait: number): Promise<Submission | [Status, string, string] | null> => {
    const active = await submissions.active(userId, new Date(now() - ACTIVE_WINDOW_MS));
    const same = active.find((a) => a.kind === req.kind && a.problemId === req.problemId && a.language === req.language && a.mode === req.mode && a.code === req.code);
    if (same) return refresh(same.id, wait);
    const mine = active.filter((a) => a.kind === req.kind);
    if (req.kind === 'submit' && mine.length >= SUBMIT_ACTIVE) return [429, 'submit_in_progress', '이전 제출을 채점하고 있어요. 끝난 뒤 다시 제출해 주세요.'];
    if (req.kind === 'run')
      for (const old of mine.slice(0, Math.max(0, mine.length - RUN_ACTIVE + 1))) {
        const st = await judge.cancel(old.id).catch(() => null);
        if (st) await record(st);
      }
    return null;
  };

  /** 기록을 남기고 judge에 맡긴다. judge가 거절하면(잘못된 케이스, 요청이 많음 등) 기록을 지우고 오류를 그대로 돌려준다. */
  const enqueue = async (userId: string, req: SubmissionRequest, wait: number, timeLimitOverride?: number): Promise<Submission | [Status, string, string, number?]> => {
    const problem = req.problemId ? await problems.get(req.problemId, userId) : null;
    if (req.problemId && !problem) return [404, 'not_found', '없는 문제입니다.'];
    const admitted = await admit(userId, req, wait);
    if (admitted) return admitted;
    const timeLimitMs = problem?.timeLimitMs ?? timeLimitOverride ?? 10_000;
    // 코드 실행은 보이는 케이스, 제출은 히든 테스트셋(없으면 요청의 케이스)
    const ref = req.kind === 'submit' ? problem?.hiddenTestset : null;
    const cases = ref ? null : req.kind === 'run' ? req.cases.filter((x) => !x.hidden) : req.cases;
    const id = crypto.randomUUID();
    await submissions.insert({ id, userId, problemId: req.problemId, kind: req.kind, language: req.language, mode: req.mode, code: req.code, cases, testsetHash: ref?.hash ?? null, timeLimitMs });
    try {
      const s = await judge.submit({ id, kind: req.kind, language: req.language, mode: req.mode, code: req.code, cases, testsetHash: ref?.hash ?? null, timeLimitMs }, wait);
      return (await record(s))!;
    } catch (e) {
      if (e instanceof JudgeError && e.status === 503) {
        await submissions.remove(id);
        return [503, e.code, e.message, e.retryAfter ?? 30];
      }
      if (!(e instanceof JudgeError) || e.status >= 500) throw e;
      await submissions.remove(id);
      return [e.status === 409 ? 500 : 400, e.code, e.message];
    }
  };

  /** 아직 안 끝났으면 judge에 묻는다(긴 조회). judge가 모르면 마지막으로 기록한 상태 */
  const refresh = async (id: string, wait: number): Promise<Submission | null> => {
    const cur = await submissions.get(id);
    if (!cur || isTerminal(cur.status)) return cur;
    const s = await judge.status(id, wait);
    return s ? record(s) : cur;
  };

  /** 긴 조회 대기 시간(?wait=초, 최대 25초: 프록시 응답 제한보다 충분히 짧게) */
  const waitMs = (c: Context) => Math.min(25, Math.max(0, Number(c.req.query('wait')) || 0)) * 1000;

  const limited = async (c: Context<Env>) => {
    const retry = await runLimit.hit(c.get('userId'), now());
    if (!retry) return null;
    c.header('Retry-After', String(retry));
    return fail(c, 429, 'rate_limited', '실행 요청이 너무 많습니다. 잠시 후 다시 시도하세요.');
  };

  app.post('/api/submissions', async (c) => {
    const blocked = await limited(c);
    if (blocked) return blocked;
    const body = await readJson(c, SubmissionRequest);
    if (!body) return fail(c, 400, 'invalid_request', '제출 형식이 올바르지 않습니다.');
    // ?wait=초: 짧은 실행은 이 요청 하나로 결과까지 받는다
    const s = await enqueue(c.get('userId'), body, waitMs(c));
    if (Array.isArray(s)) return refuse(c, s);
    if (!isTerminal(s.status)) c.status(202);
    return ok(c, Submission, s);
  });

  app.get('/api/submissions', async (c) => {
    const raw = c.req.query('offset') ?? '0';
    if (!/^(0|[1-9]\d*)$/.test(raw) || Number(raw) > 100_000) return fail(c, 400, 'invalid_offset', '조회 위치가 올바르지 않습니다.');
    return ok(c, SubmissionHistory, await submissions.history(c.get('userId'), Number(raw)));
  });

  app.get('/api/submissions/:id/detail', async (c) => {
    const detail = await submissions.detail(c.req.param('id'), c.get('userId'));
    return detail ? ok(c, SubmissionDetail, detail) : fail(c, 404, 'not_found', '없는 제출입니다.');
  });

  app.get('/api/submissions/:id', async (c) => {
    const id = c.req.param('id');
    const s = (await submissions.ownedBy(id, c.get('userId'))) ? await refresh(id, waitMs(c)) : null;
    return s ? ok(c, Submission, s) : fail(c, 404, 'not_found', '없는 제출입니다.');
  });

  /** 실행·채점 중지. 이미 끝난 제출이면 그대로 돌려준다. */
  app.post('/api/submissions/:id/cancel', async (c) => {
    const id = c.req.param('id');
    if (!(await submissions.ownedBy(id, c.get('userId')))) return fail(c, 404, 'not_found', '없는 제출입니다.');
    const st = await judge.cancel(id);
    const s = st ? await record(st) : await submissions.get(id);
    return ok(c, Submission, s!);
  });

  /** pahidc의 문제은행 MCP 서버가 서명해 부르는 도구 호출. 서명 비밀은 judge와 같다(외부에 열린 MCP는 없다) */
  app.post(DAILY_BANK_PATH, async (c) => {
    const body = await c.req.text();
    if (!config.judgeSecret || !(await verifyJudge(config.judgeSecret, (n) => c.req.header(n), 'POST', DAILY_BANK_PATH, body, now())))
      return fail(c, 401, 'bad_signature', '서명이 올바르지 않습니다.');
    let call: ReturnType<typeof DailyBankCall.safeParse>;
    try {
      call = DailyBankCall.safeParse(JSON.parse(body));
    } catch {
      return fail(c, 400, 'invalid_request', '요청 형식이 올바르지 않습니다.');
    }
    if (!call.success) return fail(c, 400, 'invalid_request', '요청 형식이 올바르지 않습니다.');
    const result = await bankTool(call.data.tool, call.data.args, `agent:${call.data.agent}`);
    return 'error' in result ? fail(c, 400, 'invalid_args', result.error) : c.json({ data: result.data });
  });

  /** judge가 끝난 결과를 보낸다(서명 확인). 같은 결과를 여러 번 받아도 한 번만 반영한다. */
  app.post('/api/internal/judge/results', async (c) => {
    const body = await c.req.text();
    if (!config.judgeSecret || !(await verifyJudge(config.judgeSecret, (n) => c.req.header(n), 'POST', '/api/internal/judge/results', body, now())))
      return fail(c, 401, 'bad_signature', '서명이 올바르지 않습니다.');
    let parsed: ReturnType<typeof JudgeStatus.safeParse>;
    try {
      parsed = JudgeStatus.safeParse(JSON.parse(body));
    } catch {
      return fail(c, 400, 'invalid_request', '결과 형식이 올바르지 않습니다.');
    }
    if (!parsed.success) return fail(c, 400, 'invalid_request', '결과 형식이 올바르지 않습니다.');
    const s = await record(parsed.data);
    return s ? c.json({ data: { recorded: true } }) : fail(c, 404, 'not_found', '없는 제출입니다.');
  });

  /** 동기 실행(스크립트용): judge에 맡기고 끝날 때까지 기다린다 */
  app.post('/api/run', async (c) => {
    const blocked = await limited(c);
    if (blocked) return blocked;
    const body = await readJson(c, RunRequest);
    if (!body) return fail(c, 400, 'invalid_request', '실행 요청 형식이 올바르지 않습니다.');
    const { timeLimitMs, ...rest } = body;
    let s = await enqueue(c.get('userId'), { problemId: null, kind: 'run', ...rest, cases: body.cases.map((x) => ({ ...x, hidden: false })) }, 25_000, timeLimitMs);
    if (Array.isArray(s)) return refuse(c, s);
    while (!isTerminal(s.status)) s = (await refresh(s.id, 25_000))!;
    if (s.status === 'cancelled') return fail(c, 409, 'cancelled', '실행이 중지되었습니다.');
    if (s.status === 'error' || !s.result) return fail(c, 502, 'runner_error', s.error ?? '실행하지 못했습니다.');
    return ok(c, RunResult, s.result);
  });

  return { app, problems, submissions, catalog, record };
}
