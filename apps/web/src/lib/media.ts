import { useEffect, useState } from 'react';
import { isNarrowLayout, NARROW_MAX_WIDTH } from './narrow.ts';

/** CSS 미디어 쿼리 결과를 따라간다(화면 회전·창 크기 변경 포함) */
export function useMediaQuery(query: string): boolean {
  const [match, setMatch] = useState(() => typeof globalThis.matchMedia === 'function' && globalThis.matchMedia(query).matches);
  useEffect(() => {
    const m = globalThis.matchMedia(query);
    const on = () => setMatch(m.matches);
    on();
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [query]);
  return match;
}

/** 휴대폰 배치(규칙은 narrow.ts). 화상 키보드가 열려도 바뀌지 않는다. */
export function useNarrow(): boolean {
  // 폭이 기준을 넘나들거나 터치 판정이 바뀌면 다시 그려 아래 값을 새로 읽는다
  useMediaQuery(`(max-width: ${NARROW_MAX_WIDTH}px)`);
  const coarse = useTouch();
  if (typeof document === 'undefined') return false;
  // 폭: 손가락 확대와 무관한 레이아웃 폭. 높이: 화상 키보드와 무관한 기기 화면의 짧은 변(회전해도 같다)
  const width = document.documentElement.clientWidth;
  const screenShort = Math.min(screen.width, screen.height);
  return isNarrowLayout({ width, coarse, screenShort });
}
/** 손가락으로 쓰는 기기 */
export function useTouch(): boolean {
  return useMediaQuery('(pointer: coarse)');
}
