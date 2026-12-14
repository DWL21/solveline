import { Suspense, lazy, useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isTemporaryEmail, type Language, type ProblemMode, type Session } from '@solveline/shared';
import { ApiError, api, qk } from './lib/api.ts';
import { useRoute, type Route, type Scope } from './lib/route.ts';
import { LoginScreen, startGoogleLogin } from './components/LoginScreen.tsx';
import { LegalFooter, PrivacyPage, TermsPage } from './components/Legal.tsx';
import { SignupScreen } from './components/SignupScreen.tsx';
import { AdminPage } from './components/AdminPage.tsx';
import { Avatar } from './components/Avatar.tsx';
import { Icon } from './components/Icon.tsx';
import { BootScreen, Spinner, WorkspaceSkeleton } from './components/Loading.tsx';
import { Home, scopeList } from './components/Home.tsx';
import { SubmissionHistoryPage } from './components/SubmissionHistoryPage.tsx';
import { DailyInboxPage } from './components/DailyInboxPage.tsx';
import { ImportPage } from './components/ImportPage.tsx';
import { blankProblem } from './lib/blank.ts';
import { useDraftSync } from './lib/drafts.ts';
import { loginHref, useMe } from './lib/me.ts';
import { useTheme } from './lib/theme.ts';

// 문제 화면(에디터)은 무거우므로 열 때만 받는다. 목록 화면이 뜨면 미리 받아 둔다(prefetchWorkspace).
const loadWorkspace = () => import('./components/Workspace.tsx');
const Workspace = lazy(() => loadWorkspace().then((m) => ({ default: m.Workspace })));
const prefetchWorkspace = () => {
  const run = () => void loadWorkspace();
  if ('requestIdleCallback' in globalThis) globalThis.requestIdleCallback(run, { timeout: 3000 });
  else setTimeout(run, 1500);
};

/** 경로로 여는 화면(로그인 없이도 열림). 나머지는 해시 라우터(#/...)가 다룬다. */
export function App() {
  switch (location.pathname) {
    case '/terms':
      return <TermsPage />;
    case '/privacy':
      return <PrivacyPage />;
    case '/signup':
      return <SignupScreen />;
    case '/admin':
      return <AdminPage />;
    case '/login':
      return <LoginScreen />;
    default:
      return <Main />;
  }
}

function Main() {
  const session = useQuery({ queryKey: qk.session, queryFn: api.session, staleTime: Infinity });
  if (session.isPending) return <BootScreen />;
  if (session.isError)
    return (
      <div className="p-6 text-ui">
        <p className="font-semibold text-bad">{session.error instanceof ApiError ? session.error.message : '서버에 연결할 수 없어요'}</p>
        <button type="button" className="btn-ghost mt-3" onClick={() => void session.refetch()}>
          다시 시도
        </button>
      </div>
    );
  // 로그인 오류로 돌아왔으면 로그인 화면, 아니면 비회원도 문제를 둘러볼 수 있다
  if (!session.data.authenticated && new URLSearchParams(location.search).has('auth_error')) return <LoginScreen />;
  return <Shell key={session.data.user?.email ?? 'guest'} />;
}

/** 목록에서 id 바로 뒤 문제(없으면 null) */
function nextProblemId(id: string, list: { id: string }[]) {
  const i = list.findIndex((p) => p.id === id);
  return i >= 0 ? (list[i + 1]?.id ?? null) : null;
}

function Shell() {
  const me = useMe();
  const sync = useDraftSync(me?.email);
  const qc = useQueryClient();
  const [route, go] = useRoute();
  // 로고를 누를 때마다 초기 화면을 새로 그린다: 이미 초기 화면이어도 맨 위(컬렉션 카드)로, 검색어도 지운다
  const [homeKey, setHomeKey] = useState(0);
  const [creating, setCreating] = useState(false);
  useEffect(prefetchWorkspace, []);
  // 홈에서 마지막으로 보던 범위. 문제를 닫으면 그 범위로 돌아간다.
  const [lastScope, setLastScope] = useState<Scope>(route.kind === 'home' ? route.scope : { kind: 'collections' });
  useEffect(() => {
    if (route.kind === 'home') setLastScope(route.scope);
  }, [route]);

  const logout = useMutation({
    mutationFn: () => { sync?.stop(); return api.logout(); },
    onSettled: () => {
      const out: Session = { authenticated: false, expiresAt: null, user: null };
      qc.setQueryData(qk.session, out);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== qk.session[0] });
    },
  });

  // 다음 문제: 들어온 목록(마지막으로 본 범위)의 순서에서 현재 문제 바로 뒤
  const problems = useQuery({ queryKey: qk.problems, queryFn: api.problems });
  const collections = useQuery({ queryKey: qk.collections, queryFn: api.collections });
  const nextId = route.kind === 'problem' && problems.data && collections.data ? nextProblemId(route.id, scopeList(lastScope, problems.data, collections.data)) : null;

  let page: ReactNode;
  if (route.kind === 'problem')
    page = (
      <Suspense fallback={<WorkspaceSkeleton />}>
        <Workspace
          problemId={route.id}
          onDeleted={() => go({ kind: 'home', scope: lastScope })}
          onNext={nextId ? () => go({ kind: 'problem', id: nextId }) : undefined}
          onList={() => go({ kind: 'home', scope: lastScope })}
        />
      </Suspense>
    );
  else if (route.kind === 'inbox') page = <DailyInboxPage />;
  else if (route.kind === 'import') page = <ImportPage onOpen={(id) => go({ kind: 'problem', id })} />;
  else if (route.kind === 'submissions') page = <SubmissionHistoryPage onPickProblem={(id) => go({ kind: 'problem', id })} />;
  else
    page = (
      <div key={homeKey} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <Home
          scope={route.scope}
          onScope={(scope) => go({ kind: 'home', scope })}
          onPick={(id) => go({ kind: 'problem', id })}
          onNew={() => setCreating(true)}
          footer={<LegalFooter admin={!!me?.owner} />}
        />
      </div>
    );

  return (
    <div className="flex h-full flex-col bg-ink">
      <AppHeader
        route={route}
        signedIn={!!me}
        onLogo={() => {
          setHomeKey((k) => k + 1);
          go({ kind: 'home', scope: { kind: 'collections' } });
        }}
        onList={() => go({ kind: 'home', scope: lastScope })}
        onLogout={() => logout.mutate()}
      />

      {page}

      {creating && (
        <NewProblemDialog
          scope={route.kind === 'home' ? route.scope : lastScope}
          onClose={() => setCreating(false)}
          onCreated={(pid) => {
            setCreating(false);
            go({ kind: 'problem', id: pid });
          }}
        />
      )}
    </div>
  );
}


const navLink = (active: boolean) =>
  `flex h-full items-center border-b-2 px-1 text-body font-semibold ${active ? 'border-accent text-text' : 'border-transparent text-dim hover:text-text'}`;

/** 상단바: 로고, 주 메뉴(문제 화면에서는 목록으로 돌아가기), 제출 기록, 계정 */
function AppHeader({ route, signedIn, onLogo, onList, onLogout }: Readonly<{ route: Route; signedIn: boolean; onLogo: () => void; onList: () => void; onLogout: () => void }>) {
  const ide = route.kind === 'problem';
  const unread = useQuery({ queryKey: qk.dailyInbox, queryFn: api.dailyInbox, enabled: signedIn, staleTime: 60_000 }).data?.unread ?? 0;
  return (
    <header className="code-focus-hide flex h-13 shrink-0 items-center gap-1 border-b border-line bg-bar px-3 sm:gap-5 sm:px-5">
      <a
        href="#/"
        className="-ml-1 flex items-center gap-2 rounded-md px-1 py-1"
        title="문제 선택 화면으로"
        onClick={(e) => {
          e.preventDefault();
          onLogo();
        }}
      >
        <img src="/icon.svg" alt="" className="size-6" />
        <span className="text-lead font-extrabold tracking-tight max-[359px]:hidden">Solveline</span>
      </a>
      {ide ? (
        <button type="button" className="btn-quiet ml-1 gap-1 px-2" onClick={onList}>
          <Icon name="left" size={14} /> 문제 목록
        </button>
      ) : (
        <nav className="ml-2 flex h-full items-center gap-4 max-sm:hidden" aria-label="주 메뉴">
          <a href="#/" className={navLink(route.kind === 'home')} aria-current={route.kind === 'home' ? 'page' : undefined}>
            문제
          </a>
          {signedIn && (
            <a href="#/submissions" className={navLink(route.kind === 'submissions')} aria-current={route.kind === 'submissions' ? 'page' : undefined}>
              제출 기록
            </a>
          )}
          {signedIn && (
            <a href="#/inbox" className={navLink(route.kind === 'inbox')} aria-current={route.kind === 'inbox' ? 'page' : undefined}>
              인박스{unread > 0 && <span className="ml-1 text-caption font-bold text-accent-text">{unread}</span>}
            </a>
          )}
        </nav>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
        {signedIn && (ide ? (
          <a href="#/submissions" className="btn-quiet px-2 text-ui">제출 기록</a>
        ) : (
          <a href="#/submissions" className={`btn-quiet px-2 sm:hidden ${route.kind === 'submissions' ? 'text-text' : ''}`} aria-current={route.kind === 'submissions' ? 'page' : undefined}>제출 기록</a>
        ))}
        {signedIn && !ide && (
          <a href="#/inbox" className={`btn-quiet px-2 sm:hidden ${route.kind === 'inbox' ? 'text-text' : ''}`} aria-current={route.kind === 'inbox' ? 'page' : undefined}>
            인박스{unread > 0 && <span className="ml-1 text-caption font-bold text-accent-text">{unread}</span>}
          </a>
        )}
        <ThemeToggle className={signedIn ? 'max-sm:hidden' : ''} />
        <UserMenu onLogout={onLogout} />
      </div>
    </header>
  );
}

/** 다크·라이트 바꾸기. 휴대폰에서 로그인했으면 상단바가 좁아 계정 메뉴 안에 둔다. */
function ThemeToggle({ className = '' }: Readonly<{ className?: string }>) {
  const [theme, setTheme] = useTheme();
  const next = theme === 'dark' ? 'light' : 'dark';
  const label = next === 'light' ? '라이트 모드로 바꾸기' : '다크 모드로 바꾸기';
  return (
    <button type="button" className={`btn-quiet size-9 px-0 ${className}`} aria-label={label} title={label} onClick={() => setTheme(next)}>
      <Icon name={next === 'light' ? 'sun' : 'moon'} size={18} />
    </button>
  );
}

/** 상단바 오른쪽: 로그인한 계정. 누르면 로그아웃. */
function UserMenu({ onLogout }: Readonly<{ onLogout: () => void }>) {
  const me = useMe();
  const [theme, setTheme] = useTheme();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !(e.target as Element).closest('[data-user-menu]')) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  if (!me)
    return (
      <a href={loginHref()} className="btn-primary min-h-8 px-3.5">
        로그인
      </a>
    );
  const temporary = isTemporaryEmail(me.email);
  const label = me.name || me.email;
  return (
    <div className="relative" data-user-menu>
      <button type="button" className="flex items-center gap-2 rounded-full py-1 pr-1 pl-1 hover:bg-raised sm:pr-2.5" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Avatar picture={me.picture} email={me.email} name={temporary ? me.name : undefined} size={24} />
        <span className="hidden max-w-44 truncate text-ui font-semibold text-dim sm:inline">{label}</span>
      </button>
      {open && (
        <div className="absolute right-0 z-40 mt-1.5 w-60 rounded-lg border border-line bg-panel p-1.5 shadow-overlay">
          <div className="border-b border-line px-2.5 pt-1.5 pb-2.5">
            <p className="truncate text-ui font-semibold">{me.name || me.email}</p>
            <p className="truncate text-caption text-dim">{temporary ? '임시 계정' : me.email}</p>
            {me.editor && <p className="mt-1.5 inline-block rounded bg-accent/10 px-1.5 py-0.5 text-caption font-semibold text-accent-text">편집 권한</p>}
          </div>
          <button type="button" className="mt-1 flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-ui hover:bg-raised sm:hidden" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={16} /> {theme === 'dark' ? '라이트 모드' : '다크 모드'}
          </button>
          {temporary && (
            <button type="button" className="mt-1 w-full rounded-md px-2.5 py-2 text-left text-ui font-semibold text-accent-text hover:bg-raised" onClick={startGoogleLogin}>
              Google 계정으로 가입하기
            </button>
          )}
          <button type="button" className="mt-1 w-full rounded-md px-2.5 py-2 text-left text-ui hover:bg-raised" onClick={onLogout}>
            로그아웃
          </button>
        </div>
      )}
    </div>
  );
}

/** 새 문제: 보던 폴더를 기본값으로 하고, 컬렉션을 보던 중이면 그 컬렉션 끝에 넣는다. */
function NewProblemDialog({ scope, onClose, onCreated }: Readonly<{ scope: Scope; onClose: () => void; onCreated: (id: string) => void }>) {
  const qc = useQueryClient();
  const folders = useQuery({ queryKey: qk.folders, queryFn: api.folders });
  const collections = useQuery({ queryKey: qk.collections, queryFn: api.collections });
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<ProblemMode>('function');
  const [language, setLanguage] = useState<Language>('java');
  const [folderId, setFolderId] = useState<string | null>(scope.kind === 'folder' ? scope.id : null);
  const collection = scope.kind === 'collection' ? collections.data?.find((c) => c.id === scope.id) : undefined;
  const create = useMutation({
    mutationFn: async () => {
      const p = await api.createProblem(blankProblem(title.trim() || '새 문제', mode, language, folderId));
      if (collection) await api.setCollectionItems(collection.id, [...collection.problemIds, p.id]);
      return p;
    },
    onSuccess: (p) => {
      qc.setQueryData(qk.problem(p.id), p);
      void qc.invalidateQueries({ queryKey: qk.problems });
      void qc.invalidateQueries({ queryKey: qk.collections });
      onCreated(p.id);
    },
  });
  return (
    <dialog open className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-4 h-auto max-h-none w-auto max-w-none text-inherit" aria-modal="true" aria-label="새 문제">
      <form
        className="w-full max-w-md rounded-xl border border-line bg-panel p-6 shadow-overlay"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <h2 className="text-lead font-bold">새 문제</h2>
        <label className="mt-4 flex flex-col gap-1.5">
          <span className="text-caption font-bold text-dim">제목</span>
          <input className="field font-sans text-body" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="예: 두 개 뽑아서 더하기" autoFocus />
        </label>
        <fieldset className="mt-4">
          <legend className="mb-1.5 text-caption font-bold text-dim">문제 형식</legend>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                ['function', 'solution 함수', '함수의 반환값으로 채점'],
                ['stdin', '표준 입출력', '입력을 읽고 출력으로 채점'],
              ] as const
            ).map(([m, name, hint]) => (
              <label key={m} className={`cursor-pointer rounded-md border p-3 ${mode === m ? 'border-accent bg-accent/10' : 'border-line-strong hover:border-dim'}`}>
                <input type="radio" name="mode" className="sr-only" checked={mode === m} onChange={() => setMode(m)} />
                <span className="block text-ui font-bold">{name}</span>
                <span className="block text-caption text-faint">{hint}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="mt-4 flex flex-col gap-1.5">
          <span className="text-caption font-bold text-dim">폴더</span>
          <select
            value={folderId ?? ''}
            onChange={(e) => setFolderId(e.target.value || null)}
            className="h-[34px] rounded-md border border-line-strong bg-panel px-2 text-ui outline-none focus:border-accent"
          >
            <option value="">선택 안 함</option>
            {folders.data?.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        {collection && (
          <p className="mt-2 text-caption text-faint">'{collection.name}' 컬렉션 맨 뒤에 추가돼요.</p>
        )}
        <label className="mt-4 flex flex-col gap-1.5">
          <span className="text-caption font-bold text-dim">언어</span>
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value as Language)}
            className="h-[34px] rounded-md border border-line-strong bg-panel px-2 text-ui font-semibold outline-none focus:border-accent"
          >
            <option value="java">Java</option>
            <option value="python">Python3</option>
          </select>
        </label>
        {create.isError && <p className="mt-3 text-ui font-semibold text-bad">{create.error instanceof ApiError ? create.error.message : '문제를 만들지 못했어요'}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="btn-quiet" onClick={onClose}>
            취소
          </button>
          <button type="submit" className="btn-primary" disabled={create.isPending}>
            {create.isPending ? (
              <>
                <Spinner size={14} /> 만드는 중
              </>
            ) : (
              '만들기'
            )}
          </button>
        </div>
      </form>
    </dialog>
  );
}
