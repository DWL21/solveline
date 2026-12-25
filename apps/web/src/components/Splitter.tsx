import { useCallback, useEffect, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';

type Layout = { leftPct: number; editorPct: number };
const KEY = 'solveline.layout.v1';
/** 예전 이름(codetest) 시절의 키. 새 키가 없을 때만 읽는다. */
const LEGACY_KEY = 'codetest.layout.v1';
export const DEFAULT_LAYOUT: Layout = { leftPct: 40, editorPct: 60 };
export const LIMITS = { leftPct: [20, 75], editorPct: [15, 85] } as const;

const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v));

/** 창 크기(%)를 이 브라우저에 기억한다. 저장소를 못 쓰면 기본값으로 동작. */
export function useLayout() {
  const [layout, setLayout] = useState<Layout>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? localStorage.getItem(LEGACY_KEY) ?? 'null') as Partial<Layout> | null;
      return {
        leftPct: clamp(Number(v?.leftPct) || DEFAULT_LAYOUT.leftPct, LIMITS.leftPct),
        editorPct: clamp(Number(v?.editorPct) || DEFAULT_LAYOUT.editorPct, LIMITS.editorPct),
      };
    } catch {
      return DEFAULT_LAYOUT;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(layout));
    } catch {
      /* 저장소를 쓸 수 없는 환경 */
    }
  }, [layout]);
  const set = useCallback((key: keyof Layout, v: number) => setLayout((l) => ({ ...l, [key]: clamp(v, LIMITS[key]) })), []);
  return { layout, set };
}

/**
 * 끌어서 크기를 바꾸는 경계. container 안에서 포인터 위치를 %로 바꿔 onChange에 넘긴다.
 * 더블클릭하면 기본값, 포커스 후 방향키로 2%씩 조절.
 */
export function Splitter({
  direction,
  container,
  value,
  defaultValue,
  label,
  onChange,
}: Readonly<{
  direction: 'vertical' | 'horizontal';
  container: RefObject<HTMLElement | null>;
  value: number;
  defaultValue: number;
  label: string;
  onChange: (pct: number) => void;
}>) {
  const [dragging, setDragging] = useState(false);
  const vertical = direction === 'vertical';

  const toPct = (e: PointerEvent) => {
    const r = container.current?.getBoundingClientRect();
    if (!r) return value;
    return vertical ? ((e.clientX - r.left) / r.width) * 100 : ((e.clientY - r.top) / r.height) * 100;
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    // 왼쪽 버튼(터치·펜은 0)만 끌기로 친다. 오른쪽 클릭은 메뉴가 떠서 pointerup이 오지 않을 수 있다.
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    // 창 밖에서 놓는 등으로 pointerup을 놓쳤으면 버튼이 떨어진 것을 보고 끝낸다.
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      setDragging(false);
      return;
    }
    onChange(toPct(e));
  };
  const stop = () => setDragging(false);

  // 끄는 동안 글자가 선택되거나 커서가 바뀌지 않게
  useEffect(() => {
    if (!dragging) return;
    const prev = [document.body.style.userSelect, document.body.style.cursor];
    document.body.style.userSelect = 'none';
    document.body.style.cursor = vertical ? 'col-resize' : 'row-resize';
    // 다른 창으로 포커스가 넘어가거나(blur) 탭이 가려지면(visibilitychange) 끌기를 끝낸다.
    // 탭 전환은 blur 없이 visibilitychange만 오는 경우가 있다.
    const onHidden = () => {
      if (document.visibilityState === 'hidden') stop();
    };
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('blur', stop);
      document.removeEventListener('visibilitychange', onHidden);
      [document.body.style.userSelect, document.body.style.cursor] = prev as [string, string];
    };
  }, [dragging, vertical]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -2, ArrowUp: -2, ArrowRight: 2, ArrowDown: 2 }[e.key];
    if (step === undefined) return;
    if (vertical !== (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
    e.preventDefault();
    onChange(value + step);
  };

  return (
    <div
      role="separator"
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-valuenow={Math.round(value)}
      tabIndex={0}
      title="끌어서 크기 조절 · 더블클릭하면 원래대로"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onDoubleClick={() => onChange(defaultValue)}
      onKeyDown={onKeyDown}
      className={`group relative z-10 hidden shrink-0 outline-none md:block ${vertical ? 'w-1.5 cursor-col-resize' : 'h-1.5 cursor-row-resize'} ${
        // 놓은 뒤에도 커서가 경계 위에 남으므로 hover는 파란색이 아닌 진한 선으로만 표시한다.
        dragging ? 'bg-accent' : 'bg-line hover:bg-line-strong focus-visible:bg-accent'
      }`}
    />
  );
}
