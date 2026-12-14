import { describe, expect, it } from 'vitest';
import type { ImportDraft, ImportRequest, JudgeJob, JudgeStatus } from '@solveline/shared';
import { MemoryObjectStore } from '@solveline/judge/r2';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db-node.ts';
import { ImportError, type ProblemImporter } from '../src/importer.ts';
import type { Judge } from '../src/judge.ts';

// 문제 가져오기(#242): 가져온 문제는 주인만 보고, 공용 목록·카탈로그(R2)·컬렉션에 올라가지 않는다.

const TOKEN = 't'.repeat(32);

const draft: ImportDraft = {
  title: 'A+B',
  description: '두 정수 A와 B를 입력받아 A+B를 출력한다.',
  mode: 'stdin',
  params: [],
  timeLimitMs: 2000,
  cases: [{ id: 'ex1', args: [], stdin: '1 2\n', expected: '3', hidden: false }],
  starterCode: { java: 'public class Main { public static void main(String[] a) {} }\n', python: 'import sys\n' },
  language: 'python',
  source: { platform: 'boj', url: 'https://www.acmicpc.net/problem/1000', ref: '1000' },
  notes: [],
};

/** 채점 서비스 흉내: 받은 작업을 바로 끝낸다 */
function fakeJudge(jobs: JudgeJob[]): Judge {
  const done = (job: JudgeJob): JudgeStatus => ({
    id: job.id, status: 'done', ahead: null, caseIds: (job.cases ?? []).map((c) => c.id),
    result: { compile: { ok: true, output: '' }, results: (job.cases ?? []).map((c) => ({ id: c.id, status: 'pass', actual: '3', stdout: '3', stderr: '', timeMs: 1, memoryMb: 1 })) },
    score: 100, error: null, finishedAt: new Date().toISOString(),
  });
  return {
    submit: async (job) => (jobs.push(job), done(job)),
    status: async () => null,
    cancel: async () => null,
    putTestset: async () => null,
    testset: async () => null,
    putTestsetStream: async () => ({ ref: null, response: new Response('{}') }),
    testsetStream: async () => null,
    runtime: async () => ({ runner: 'up', versions: { java: '21.0.2', python: '3.13.13' } }),
  };
}

function setup(opts: { importer?: ProblemImporter | null } = {}) {
  const config = loadConfig({ OWNER_EMAIL: 'owner@example.com', SESSION_SECRET: 'x'.repeat(40), JUDGE_SECRET: 'j'.repeat(40), DATA_DIR: ':memory:', TEST_AUTH_TOKEN: TOKEN });
  const db = openDb(':memory:');
  const store = new MemoryObjectStore();
  const requests: ImportRequest[] = [];
  const importer: ProblemImporter | null =
    opts.importer === undefined
      ? {
          parse: async (req) => {
            requests.push(req);
            return draft;
          },
        }
      : opts.importer;
  const jobs: JudgeJob[] = [];
  const { app } = createApp({ config, db, judge: fakeJudge(jobs), objectStore: store, importer });

  const login = async (email: string, editor = false) => {
    const res = await app.request('/api/test/session', { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-auth': TOKEN }, body: JSON.stringify({ email, editor }) });
    expect(res.status).toBe(200);
    return { cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith('solveline_session='))!, email };
  };
  type Who = Awaited<ReturnType<typeof login>> | null;
  const call = (who: Who, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...(who ? { cookie: who.cookie, 'x-draft-owner': who.email } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const json = async <T>(res: Response | Promise<Response>) => ((await (await res).json()) as { data: T }).data;
  /** R2에 게시한 모든 내용(글) */
  const published = () => [...store.objects.entries()].map(([k, v]) => `${k}\n${new TextDecoder().decode(v.body)}`).join('\n');
  return { app, db, call, json, login, requests, jobs, published };
}

/** 가져와서 저장하기까지 */
async function importOne(s: ReturnType<typeof setup>, who: Awaited<ReturnType<ReturnType<typeof setup>['login']>>) {
  const parsed = await s.call(who, 'POST', '/api/me/imports/parse', { url: 'https://www.acmicpc.net/problem/1000' });
  expect(parsed.status).toBe(200);
  const saved = await s.call(who, 'POST', '/api/me/imports', await s.json<ImportDraft>(parsed));
  expect(saved.status).toBe(200);
  return s.json<{ id: string; owned?: boolean; source?: unknown; title: string }>(saved);
}

describe('문제 가져오기', () => {
  it('해석 키가 없으면 꺼져 있다', async () => {
    const s = setup({ importer: null });
    expect(await s.json<{ importEnabled: boolean }>(s.call(null, 'GET', '/api/public/config'))).toMatchObject({ importEnabled: false });
    const a = await s.login('a@example.com');
    expect((await s.call(a, 'POST', '/api/me/imports/parse', { text: '문제' })).status).toBe(503);
  });

  it('로그인 사용자가 가져와 저장하면 바로 풀 수 있다', async () => {
    const s = setup();
    expect(await s.json<{ importEnabled: boolean }>(s.call(null, 'GET', '/api/public/config'))).toMatchObject({ importEnabled: true });
    expect((await s.call(null, 'POST', '/api/me/imports/parse', { text: '문제' })).status).toBe(401);
    const a = await s.login('a@example.com');
    expect((await s.call(a, 'POST', '/api/me/imports/parse', {})).status).toBe(400);
    const p = await importOne(s, a);
    expect(s.requests).toEqual([{ url: 'https://www.acmicpc.net/problem/1000' }]);
    expect(p).toMatchObject({ title: 'A+B', owned: true, source: draft.source });

    const full = await s.json<{ cases: unknown[]; code: { python: string }; language: string; hiddenTestset: unknown }>(s.call(a, 'GET', `/api/problems/${p.id}`));
    expect(full).toMatchObject({ cases: draft.cases, code: draft.starterCode, language: 'python', hiddenTestset: null });
    expect(await s.json(s.call(a, 'GET', '/api/me/imports'))).toEqual([expect.objectContaining({ id: p.id, title: 'A+B', folderId: null })]);
    expect(await s.json(s.call(a, 'GET', `/api/me/imports/${p.id}`))).toMatchObject({ id: p.id, owned: true, source: draft.source });
    expect(await s.json(s.call(a, 'GET', '/api/problems'))).toEqual(expect.arrayContaining([expect.objectContaining({ id: p.id, owned: true })]));

    // 코드 실행·제출은 그 문제의 예제로 judge를 거친다
    const sub = await s.call(a, 'POST', '/api/submissions', { problemId: p.id, kind: 'submit', language: 'python', mode: 'stdin', code: 'print(3)', cases: draft.cases });
    expect(sub.status).toBe(200);
    expect(s.jobs.at(-1)).toMatchObject({ kind: 'submit', testsetHash: null, timeLimitMs: 2000, cases: draft.cases });
  });

  it('주인은 편집 권한 없이 내용·케이스를 고치고 지울 수 있다', async () => {
    const s = setup();
    const a = await s.login('a@example.com');
    const p = await importOne(s, a);
    const more = [...draft.cases, { id: 'mine', args: [], stdin: '5 5\n', expected: '10', hidden: false }];
    const patched = await s.call(a, 'PATCH', `/api/problems/${p.id}`, { title: 'A+B (연습)', cases: more });
    expect(patched.status).toBe(200);
    expect(await s.json(patched)).toMatchObject({ title: 'A+B (연습)', cases: more });
    // 히든 케이스는 편집 권한자의 공용 기능이다
    expect((await s.call(a, 'GET', `/api/problems/${p.id}/hidden`)).status).toBe(403);
    expect((await s.call(a, 'DELETE', `/api/problems/${p.id}`)).status).toBe(200);
    expect((await s.call(a, 'GET', `/api/problems/${p.id}`)).status).toBe(404);
    expect(await s.json(s.call(a, 'GET', '/api/me/imports'))).toEqual([]);
  });

  it('다른 사용자·편집 권한자·비회원에게는 없는 문제다', async () => {
    const s = setup();
    const a = await s.login('a@example.com');
    const p = await importOne(s, a);
    const b = await s.login('b@example.com');
    const editor = await s.login('editor@example.com', true);
    for (const who of [b, editor, null]) {
      expect((await s.call(who, 'GET', `/api/problems/${p.id}`)).status).toBe(404);
      const list = await s.json<{ id: string }[]>(s.call(who, 'GET', '/api/problems'));
      expect(list.map((x) => x.id)).not.toContain(p.id);
    }
    for (const who of [b, editor]) {
      expect((await s.call(who, 'GET', `/api/me/imports/${p.id}`)).status).toBe(404);
      expect((await s.call(who, 'GET', `/api/me/problems/${p.id}`)).status).toBe(404);
      expect(await s.json(s.call(who, 'GET', '/api/me/imports'))).toEqual([]);
      expect((await s.call(who, 'PATCH', `/api/problems/${p.id}`, { title: '바꿈' })).status).toBe(404);
      expect((await s.call(who, 'PUT', `/api/problems/${p.id}/bookmark`, { bookmarked: true })).status).toBe(404);
      expect((await s.call(who, 'PUT', `/api/problems/${p.id}/timer`, { elapsedMs: 1, solvedMs: null, paused: false })).status).toBe(404);
      expect((await s.call(who, 'GET', `/api/problems/${p.id}/hidden`)).status).toBe(who === editor ? 404 : 403);
      expect((await s.call(who, 'POST', '/api/submissions', { problemId: p.id, kind: 'run', language: 'python', mode: 'stdin', code: 'x', cases: draft.cases })).status).toBe(404);
    }
    expect((await s.call(b, 'DELETE', `/api/problems/${p.id}`)).status).toBe(403);
    expect((await s.call(editor, 'DELETE', `/api/problems/${p.id}`)).status).toBe(404);
    // 주인의 문제는 그대로다
    expect(await s.json(s.call(a, 'GET', `/api/problems/${p.id}`))).toMatchObject({ title: 'A+B' });
  });

  it('카탈로그·R2·컬렉션에 올라가지 않는다', async () => {
    const s = setup();
    const editor = await s.login('editor@example.com', true);
    // 편집 권한자가 공용 문제를 만들어 카탈로그가 게시되게 한다
    const pub = await s.call(editor, 'POST', '/api/problems', { title: '공용 문제', description: '', mode: 'stdin', params: [], cases: [], language: 'python', code: { java: '', python: '' } });
    expect(pub.status).toBe(200);
    const a = await s.login('a@example.com');
    const p = await importOne(s, a);
    await s.call(a, 'PATCH', `/api/problems/${p.id}`, { title: '고친 제목' });

    const index = await s.json<{ problems: { id: string }[] }>(s.call(null, 'GET', '/api/catalog/index'));
    expect(index.problems.map((x) => x.id)).not.toContain(p.id);
    expect((await s.call(null, 'GET', `/api/catalog/problems/${p.id}`)).status).toBe(404);
    expect(s.published()).toContain('공용 문제');
    expect(s.published()).not.toContain(p.id);

    const col = await s.json<{ id: string }>(s.call(editor, 'POST', '/api/collections', { name: '모음' }));
    expect((await s.call(editor, 'PUT', `/api/collections/${col.id}/items`, { problemIds: [p.id] })).status).toBe(400);
  });

  it('임시 계정은 쓸 수 없고, 너무 자주 하면 막는다', async () => {
    const s = setup();
    const temp = await s.login('x@temporary.invalid');
    expect((await s.call(temp, 'POST', '/api/me/imports/parse', { text: '문제' })).status).toBe(403);
    expect((await s.call(temp, 'POST', '/api/me/imports', draft)).status).toBe(403);
    const a = await s.login('a@example.com');
    for (let i = 0; i < 10; i++) expect((await s.call(a, 'POST', '/api/me/imports/parse', { text: '문제' })).status).toBe(200);
    const limited = await s.call(a, 'POST', '/api/me/imports/parse', { text: '문제' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
  });

  it('해석 실패는 그 이유를 그대로 알린다', async () => {
    const s = setup({ importer: { parse: async () => { throw new ImportError(502, 'fetch_failed', '문제 페이지가 자동으로 읽는 것을 막았어요. 붙여 넣어 주세요.'); } } });
    const a = await s.login('a@example.com');
    const res = await s.call(a, 'POST', '/api/me/imports/parse', { url: 'https://codeforces.com/problemset/problem/4/A' });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: { code: 'fetch_failed', message: '문제 페이지가 자동으로 읽는 것을 막았어요. 붙여 넣어 주세요.' } });
  });

  it('탈퇴하면 가져온 문제도 지운다', async () => {
    const s = setup();
    const a = await s.login('a@example.com');
    const p = await importOne(s, a);
    s.db.prepare('DELETE FROM users WHERE email = ?').run('a@example.com');
    expect(s.db.prepare('SELECT COUNT(*) FROM problems WHERE id = ?').pluck().get(p.id)).toBe(0);
  });
});

describe('가져온 문제 전체 등록', () => {
  const path = '/api/problems/import';

  it('운영자만 미리 본 초안을 새 공용 문제로 게시한다', async () => {
    const s = setup();
    const user = await s.login('user@example.com');
    const editor = await s.login('editor@example.com', true);
    const admin = await s.login('owner@example.com', true);
    expect((await s.call(null, 'POST', path, { draft })).status).toBe(401);
    for (const who of [user, editor]) expect((await s.call(who, 'POST', path, { draft })).status).toBe(403);
    expect((await s.call({ ...admin, email: user.email }, 'POST', path, { draft })).status).toBe(409);
    expect((await s.call(admin, 'POST', path, { draft, ownedId: 'invalid' })).status).toBe(400);
    const res = await s.call(admin, 'POST', path, { draft });
    expect(res.status).toBe(200);
    const p = await s.json<{ id: string }>(res);
    expect(p).not.toHaveProperty('owned');
    expect(await s.json(s.call(null, 'GET', `/api/catalog/problems/${p.id}`))).toMatchObject({ source: draft.source, starterCode: draft.starterCode });
    expect(s.published()).toContain(p.id);
    expect(await s.json(s.call(admin, 'GET', '/api/me/imports'))).toEqual([]);
    expect((await s.call(admin, 'POST', path, { ownedId: p.id })).status).toBe(404);
  });

  it('운영자도 타인의 비공개 문제를 볼 수 없고 본인 문제의 공용 사본에 개인 풀이가 섞이지 않는다', async () => {
    const s = setup();
    const user = await s.login('user@example.com');
    const admin = await s.login('owner@example.com', true);
    const other = await importOne(s, user);
    expect((await s.call(admin, 'GET', `/api/problems/${other.id}`)).status).toBe(404);
    expect((await s.call(admin, 'POST', path, { ownedId: other.id })).status).toBe(404);
    const mine = await importOne(s, admin);
    expect((await s.call(admin, 'PATCH', `/api/problems/${mine.id}`, {
      title: '고친 제목', memo: '개인 메모', code: { java: '', python: 'private solution' }, myCases: draft.cases,
    })).status).toBe(200);
    const res = await s.call(admin, 'POST', path, { ownedId: mine.id });
    expect(res.status).toBe(200);
    const copy = await s.json<{ id: string }>(res);
    expect(copy.id).not.toBe(mine.id);
    expect(await s.json(s.call(user, 'GET', `/api/problems/${copy.id}`))).toMatchObject({
      title: '고친 제목', source: draft.source, code: draft.starterCode, memo: '', myCases: [], lastSubmission: null,
    });
    expect((await s.call(user, 'GET', `/api/problems/${mine.id}`)).status).toBe(404);
    expect(await s.json(s.call(admin, 'GET', `/api/problems/${mine.id}`))).toMatchObject({ owned: true, memo: '개인 메모' });
    expect(s.published()).toContain(copy.id);
    for (const privateData of [other.id, mine.id, '개인 메모', 'private solution']) expect(s.published()).not.toContain(privateData);
  });
});
