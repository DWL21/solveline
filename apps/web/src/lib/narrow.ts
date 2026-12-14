/** 휴대폰 배치를 고르는 데 쓰는 값 */
export type NarrowInput = {
  /** 지금 보이는 폭(CSS px) */
  width: number;
  /** 손가락으로 쓰는 기기인가((pointer: coarse)) */
  coarse: boolean;
  /** 기기 화면의 짧은 변(CSS px, 회전과 무관) */
  screenShort: number;
};

/** 폭이 이보다 좁으면 휴대폰 배치(Tailwind md 중단점) */
export const NARROW_MAX_WIDTH = 767;
/** 터치 기기의 화면 짧은 변이 이 이하면 휴대폰(가로로 눕혀도 휴대폰 배치) */
export const PHONE_MAX_SHORT_SIDE = 500;

/**
 * 휴대폰 배치(문제·코드·결과 탭): 폭 768px 미만(세로 휴대폰·폴더블 접은 화면·iPad Split View 좁은 창),
 * 또는 화면이 작은 터치 기기(가로로 눕힌 휴대폰). 가로 휴대폰은 폭이 넓어도 높이가 낮아 좌우 분할에 키보드까지 올라오면 코드가 거의 안 보인다.
 *
 * 높이는 지금 보이는 높이가 아니라 기기 화면 크기로 본다. 보이는 높이는 화상 키보드가 올라오면 줄어서,
 * iPad 가로(특히 iOS Chrome)에서 편집기를 누르는 순간 휴대폰 배치로 바뀌어 편집기가 사라졌다(#243).
 */
export const isNarrowLayout = ({ width, coarse, screenShort }: NarrowInput): boolean =>
  width <= NARROW_MAX_WIDTH || (coarse && screenShort <= PHONE_MAX_SHORT_SIDE);
