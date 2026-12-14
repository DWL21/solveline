#!/usr/bin/env python3
"""problem.json 검증: 형식 + 기준 풀이(python)가 모든 케이스를 통과하는지. 사용: python3 verify.py problem.json"""
import json, sys

TYPES = {"배열·문자열", "해시", "스택·큐", "정렬", "이분 탐색", "투 포인터", "그리디", "완전 탐색",
         "DFS·BFS", "동적 계획법", "그래프", "트리", "수학", "구현"}


def fail(msg):
    print(f"FAIL: {msg}")
    sys.exit(1)


def main():
    p = json.load(open(sys.argv[1] if len(sys.argv) > 1 else "problem.json", encoding="utf-8"))
    for k in ("title", "type", "level", "concept", "description", "hint", "params", "cases", "starterCode", "referenceSolution"):
        if k not in p:
            fail(f"필드 없음: {k}")
    if p["type"] not in TYPES:
        fail(f"알 수 없는 유형: {p['type']}")
    if p["level"] not in (1, 2, 3, 4, 5):
        fail("level은 1~5")
    if not {"java", "python"} <= set(p["starterCode"]):
        fail("starterCode에 java·python 둘 다 필요")
    if not isinstance(p["referenceSolution"], dict) or "python" not in p["referenceSolution"]:
        fail("referenceSolution.python 필요")
    cases = p["cases"]
    shown = [c for c in cases if not c.get("hidden")]
    hidden = [c for c in cases if c.get("hidden")]
    if not 1 <= len(shown) <= 5:
        fail(f"예제는 1~5개(지금 {len(shown)})")
    if len(hidden) < 6:
        fail(f"채점 케이스 6개 이상(지금 {len(hidden)})")
    ns = {}
    exec(p["referenceSolution"]["python"], ns)
    sol = ns.get("solution")
    if not callable(sol):
        fail("referenceSolution.python에 solution 함수 없음")
    for i, c in enumerate(cases):
        args = c["args"]
        if sum(len(a) for a in args) > 2000:
            fail(f"케이스 {i}: args 합계 2,000자 초과")
        if len(args) != len(p["params"]):
            fail(f"케이스 {i}: args 수가 params와 다름")
        got = sol(*[json.loads(a) for a in args])
        want = json.loads(c["expected"])
        if json.dumps(got, sort_keys=True) != json.dumps(want, sort_keys=True):
            fail(f"케이스 {i}: 기대 {c['expected']} / 실제 {json.dumps(got, ensure_ascii=False)}")
    print(f"PASS: {p['title']} ({p['type']} L{p['level']}) 예제 {len(shown)} · 채점 {len(hidden)}")


main()
