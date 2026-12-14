import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNarrowLayout } from '../src/lib/narrow.ts';

// 기기 화면 크기(짧은 변)와 지금 보이는 폭으로 휴대폰 배치(문제·코드·결과 탭)를 고른다.
const cases = [
  // [설명, 입력, 휴대폰 배치]
  ['세로 휴대폰', { width: 390, coarse: true, screenShort: 390 }, true],
  ['가로로 눕힌 휴대폰', { width: 844, coarse: true, screenShort: 390 }, true],
  ['iPad 세로', { width: 820, coarse: true, screenShort: 820 }, false],
  ['iPad 가로', { width: 1180, coarse: true, screenShort: 820 }, false],
  ['iPad mini 세로(폭 768 미만)', { width: 744, coarse: true, screenShort: 744 }, true],
  ['iPad Split View 좁은 창', { width: 507, coarse: true, screenShort: 820 }, true],
  ['데스크톱', { width: 1440, coarse: false, screenShort: 900 }, false],
  ['데스크톱 좁은 창', { width: 600, coarse: false, screenShort: 900 }, true],
];

for (const [name, input, narrow] of cases) {
  test(`${name} → ${narrow ? '휴대폰 배치' : '좌우 분할'}`, () => {
    assert.equal(isNarrowLayout(input), narrow);
  });
}

test('iPad 가로에서 화상 키보드가 올라와 보이는 높이가 줄어도 좌우 분할을 유지한다', () => {
  // 보이는 높이(키보드 위 영역)는 판단에 쓰지 않는다: 기기 화면은 그대로다
  assert.equal(isNarrowLayout({ width: 1180, coarse: true, screenShort: 820 }), false);
});
