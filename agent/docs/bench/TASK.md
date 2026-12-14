Solveline 일일 미니 문제를 1개 새로 만든다. 출제 기준은 GUIDE.md를 그대로 따른다.

1. GUIDE.md를 읽는다. 유형은 GUIDE.md의 "유형별 핵심 개념" 제목 중 하나, 난이도는 2~4.
2. 결과를 problem.json 하나로 쓴다. 형식:
   {"title", "type", "level", "concept"(학습 목표 개념), "description"(마크다운), "hint",
    "params": [매개변수 이름…], "cases": [{"args": [매개변수별 JSON 리터럴 텍스트…], "expected": "반환값 JSON 텍스트", "hidden": bool}…],
    "starterCode": {"java": "...", "python": "..."}, "referenceSolution": {"python": "..."}}
3. `python3 verify.py problem.json`으로 검증한다. FAIL이면 고쳐서 PASS가 될 때까지 다시 한다(최대 3번).
4. 마지막 답: 제목·유형·난이도·학습 목표 개념과 verify 결과를 한 줄씩. 인터넷은 쓰지 않는다.
