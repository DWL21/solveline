import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IMPORT_PLATFORM_LABELS, type ImportDraft, type TestCase } from '@solveline/shared';
import { ApiError, api, qk } from '../lib/api.ts';
import { loginHref, useMe } from '../lib/me.ts';
import { Icon } from './Icon.tsx';
import { Spinner } from './Loading.tsx';

const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : '요청을 처리하지 못했어요');

/**
 * 문제 가져오기: 외부 플랫폼 문제의 링크나 본문을 해석해 미리 보고, 나만 보는 문제로 저장한다.
 * 링크를 읽지 못하면(자동 수집 차단 등) 본문 붙여 넣기로 안내한다.
 */
export function ImportPage({ onOpen }: Readonly<{ onOpen: (id: string) => void }>) {
  const me = useMe();
  const qc = useQueryClient();
  const config = useQuery({ queryKey: qk.publicConfig, queryFn: api.publicConfig, staleTime: Infinity });
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [draft, setDraft] = useState<ImportDraft | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  const parse = useMutation({
    mutationFn: () => api.parseImport({ url: url.trim() || undefined, text: text.trim() || undefined }),
    onSuccess: setDraft,
    // 링크를 읽지 못하면 붙여 넣기 칸으로 보낸다
    onError: (e) => {
      if (e instanceof ApiError && (e.code === 'fetch_failed' || e.code === 'unsupported_url')) textRef.current?.focus();
    },
  });
  const save = useMutation({
    mutationFn: ({ draft, publish }: { draft: ImportDraft; publish: boolean }) =>
      publish ? api.publishImport({ draft }, me!.email) : api.saveImport(draft),
    onSuccess: (p) => {
      qc.setQueryData(qk.problem(p.id), p);
      void qc.invalidateQueries({ queryKey: qk.problems });
      onOpen(p.id);
    },
  });

  if (!me)
    return (
      <Page>
        <p className="mt-2 text-body text-dim">로그인하면 다른 사이트의 문제를 가져와 풀 수 있어요.</p>
        <a href={loginHref()} className="btn-primary mt-5 inline-flex">로그인</a>
      </Page>
    );
  if (config.data && !config.data.importEnabled)
    return (
      <Page>
        <p className="mt-2 text-body text-dim">지금은 문제 가져오기를 쓸 수 없어요.</p>
      </Page>
    );

  if (draft)
    return (
      <Page>
        <DraftPreview
          draft={draft}
          onTitle={(title) => setDraft({ ...draft, title })}
          saving={save.isPending}
          error={save.isError ? errMsg(save.error) : null}
          canPublish={me.owner && me.editor}
          onSave={(publish) => save.mutate({ draft: { ...draft, title: draft.title.trim() }, publish })}
          onBack={() => {
            save.reset();
            setDraft(null);
          }}
        />
      </Page>
    );

  const canParse = (url.trim() || text.trim()) && !parse.isPending;
  return (
    <Page>
      <p className="mt-2 max-w-2xl text-body text-dim">
        백준·프로그래머스·LeetCode·Codeforces 문제 링크를 넣거나, 문제 본문을 그대로 붙여 넣으세요. 제목·설명·예제·시작 코드로 바꿔 <strong className="font-semibold text-text">나만 볼 수 있는 문제</strong>로 가져와요.{me.owner && me.editor && ' 미리보기에서 전체 문제로 등록할 수도 있어요.'}
      </p>
      <form
        className="mt-6 flex max-w-2xl flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canParse) parse.mutate();
        }}
      >
        <label className="flex flex-col gap-1.5">
          <span className="text-ui font-semibold">문제 링크</span>
          <input
            className="field h-11 font-sans text-body"
            type="url"
            inputMode="url"
            placeholder="https://www.acmicpc.net/problem/1000"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            disabled={parse.isPending}
          />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-ui font-semibold">
            문제 본문 <span className="font-normal text-dim">(링크로 안 될 때, 또는 다른 사이트 문제)</span>
          </span>
          <textarea
            ref={textRef}
            className="field min-h-48 resize-y py-2 font-sans text-ui leading-relaxed"
            placeholder="문제 설명·입력·출력·제한·예제를 그대로 복사해 붙여 넣으세요."
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={parse.isPending}
            maxLength={60_000}
          />
          {text.trim() && url.trim() && <span className="text-caption text-dim">본문이 있으면 링크는 읽지 않고 출처로만 남겨요.</span>}
        </label>
        {parse.isError && (
          <p role="alert" className="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-ui text-bad">
            ✗ {errMsg(parse.error)}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className="btn-primary h-11 min-w-32" disabled={!canParse}>
            {parse.isPending ? (
              <>
                <Spinner /> 문제를 읽는 중
              </>
            ) : (
              '문제 읽기'
            )}
          </button>
          {parse.isPending && <span className="text-ui text-dim">30초쯤 걸릴 수 있어요.</span>}
        </div>
        <p className="text-caption text-dim">원문 링크를 출처로 남겨요. 히든 채점 케이스는 가져올 수 없어 예제로만 채점해요. 문제 본문은 해석을 위해 OpenAI Codex로 보내요. 개인정보는 넣지 마세요.</p>
      </form>
    </Page>
  );
}

function Page({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl flex-1 px-4 pt-6 pb-10 sm:px-8 sm:pt-8">
        <nav className="mb-2 text-ui" aria-label="경로">
          <a href="#/imported" className="text-dim hover:text-text hover:underline">가져온 문제</a>
        </nav>
        <h1 className="text-title font-bold tracking-tight sm:text-headline">문제 가져오기</h1>
        {children}
      </div>
    </div>
  );
}

const caseText = (c: TestCase, mode: ImportDraft['mode'], params: string[]) =>
  mode === 'function' ? params.map((p, i) => `${p} = ${c.args[i] ?? ''}`).join('\n') : c.stdin;

/** 해석 결과 미리 보기: 제목만 여기서 고치고, 나머지는 문제 화면의 편집 모드에서 고친다 */
function DraftPreview({
  draft,
  canPublish,
  onTitle,
  saving,
  error,
  onSave,
  onBack,
}: Readonly<{ draft: ImportDraft; onTitle: (t: string) => void; saving: boolean; error: string | null; canPublish: boolean; onSave: (publish: boolean) => void; onBack: () => void }>) {
  const { source } = draft;
  const label = `${IMPORT_PLATFORM_LABELS[source.platform]}${source.ref ? ` ${source.ref}` : ''}`;
  return (
    <div className="mt-6 flex max-w-3xl flex-col gap-5">
      <label className="flex flex-col gap-1.5">
        <span className="text-ui font-semibold">제목</span>
        <input className="field h-11 font-sans text-body font-semibold" value={draft.title} maxLength={200} onChange={(e) => onTitle(e.target.value)} />
      </label>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-ui">
        <dt className="text-dim">출처</dt>
        <dd>
          {source.url ? (
            <a href={source.url} target="_blank" rel="noopener noreferrer nofollow" className="font-semibold text-accent-text hover:underline">
              {label} ↗
            </a>
          ) : (
            label
          )}
        </dd>
        <dt className="text-dim">형식</dt>
        <dd>{draft.mode === 'function' ? `함수형 · solution(${draft.params.join(', ')})` : '입출력형(표준 입력·출력)'}</dd>
        <dt className="text-dim">시간 제한</dt>
        <dd>케이스당 {draft.timeLimitMs / 1000}초</dd>
      </dl>
      {draft.notes.length > 0 && (
        <ul className="flex flex-col gap-1 rounded-md border border-warn/40 bg-warn/10 px-4 py-3 text-ui text-warn" aria-label="확인할 점">
          {draft.notes.map((n) => (
            <li key={n}>! {n}</li>
          ))}
        </ul>
      )}
      <section aria-label="문제 설명">
        <h2 className="pane-title mb-2">설명</h2>
        <div className="max-h-80 overflow-y-auto rounded-md border border-line bg-panel px-4 py-3 text-ui leading-relaxed whitespace-pre-wrap">{draft.description || '설명이 없어요'}</div>
      </section>
      <section aria-label="예제">
        <h2 className="pane-title mb-2">예제 {draft.cases.length}개</h2>
        {draft.cases.length === 0 ? (
          <p className="text-ui text-dim">예제가 없어요. 가져온 뒤 테스트 케이스를 직접 더해 주세요.</p>
        ) : (
          <ol className="grid gap-3 sm:grid-cols-2">
            {draft.cases.map((c, i) => (
              <li key={c.id} className="min-w-0 rounded-md border border-line bg-panel p-3 text-caption">
                <p className="mb-1 font-semibold text-dim">예제 {i + 1}</p>
                <p className="text-faint">{draft.mode === 'function' ? '입력' : '표준 입력'}</p>
                <pre className="mt-0.5 max-h-32 overflow-auto rounded bg-base px-2 py-1 font-mono">{caseText(c, draft.mode, draft.params)}</pre>
                <p className="mt-2 text-faint">{draft.mode === 'function' ? '반환값' : '출력'}</p>
                <pre className="mt-0.5 max-h-32 overflow-auto rounded bg-base px-2 py-1 font-mono">{c.expected}</pre>
              </li>
            ))}
          </ol>
        )}
      </section>
      {error && (
        <p role="alert" className="rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-ui text-bad">
          ✗ {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn-primary h-11 min-w-32" disabled={saving || !draft.title.trim()} onClick={() => onSave(false)}>
          {saving ? <Spinner /> : <Icon name="check" size={14} />} {canPublish ? '나만 보기로 저장' : '가져와서 풀기'}
        </button>
        {canPublish && (
          <button
            type="button"
            className="btn-ghost h-11"
            disabled={saving || !draft.title.trim()}
            onClick={() => {
              if (confirm(`“${draft.title.trim()}”을 전체 문제로 등록할까요? 비회원도 설명, 예제, 시작 코드와 출처를 볼 수 있어요.`)) onSave(true);
            }}
          >
            전체 문제로 등록
          </button>
        )}
        <button type="button" className="btn-ghost h-11" disabled={saving} onClick={onBack}>
          다시 입력
        </button>
      </div>
      <p className="text-caption text-dim">설명·예제·시작 코드는 가져온 뒤 문제 화면의 편집 모드에서 고칠 수 있어요.</p>
    </div>
  );
}
