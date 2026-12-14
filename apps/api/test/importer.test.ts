import { describe, expect, it } from 'vitest';
import { codexExtractor, createImporter, detectSource, fetchSourceText, htmlToText, ImportError, toDraft, type Extracted } from '../src/importer.ts';

// 문제 가져오기(#242)의 링크 판별·본문 추출·모델 출력 검사. 외부 페이지는 직접 만든 작은 HTML로 흉내 낸다(원문을 저장소에 두지 않는다).

const extracted = (over: Partial<Extracted> = {}): Extracted => ({
  isProblem: true,
  platform: 'programmers',
  problemRef: '42576',
  title: '완주하지 못한 선수',
  descriptionMarkdown: '참가자 중 완주하지 못한 한 명을 찾는다.',
  mode: 'function',
  params: ['participant', 'completion'],
  examples: [{ args: ['["leo", "kiki"]', '["kiki"]'], stdin: '', expected: '"leo"' }],
  timeLimitMs: null,
  javaStarter: 'class Solution {\n    public String solution(String[] participant, String[] completion) {\n        return "";\n    }\n}',
  pythonStarter: 'def solution(participant, completion):\n    return ""',
  notes: [],
  ...over,
});

const source = { platform: 'programmers' as const, url: 'https://school.programmers.co.kr/learn/courses/30/lessons/42576', ref: '42576' };

const reject = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ImportError) return e;
    throw e;
  }
  throw new Error('ImportError가 나야 합니다');
};

describe('detectSource', () => {
  it('지원하는 링크를 정식 주소로 바꾼다', () => {
    expect(detectSource('https://www.acmicpc.net/problem/1000')).toEqual({ platform: 'boj', url: 'https://www.acmicpc.net/problem/1000', ref: '1000' });
    expect(detectSource('http://acmicpc.net/problem/2557/')).toMatchObject({ platform: 'boj', ref: '2557' });
    expect(detectSource('https://programmers.co.kr/learn/courses/30/lessons/42576?language=java')).toMatchObject({ platform: 'programmers', url: 'https://school.programmers.co.kr/learn/courses/30/lessons/42576' });
    expect(detectSource('https://leetcode.com/problems/two-sum/description/')).toEqual({ platform: 'leetcode', url: 'https://leetcode.com/problems/two-sum/', ref: 'two-sum' });
    expect(detectSource('https://codeforces.com/contest/4/problem/a')).toEqual({ platform: 'codeforces', url: 'https://codeforces.com/problemset/problem/4/A', ref: '4A' });
    expect(detectSource('https://codeforces.com/problemset/problem/1872/B')).toMatchObject({ ref: '1872B' });
  });

  it('다른 주소·경로는 읽지 않는다(정해 둔 주소만 요청한다)', () => {
    for (const u of ['https://evil.example/problem/1000', 'https://acmicpc.net.evil.example/problem/1', 'https://www.acmicpc.net/board/1', 'ftp://acmicpc.net/problem/1', 'not a url', 'https://leetcode.com/problems/../admin'])
      expect(detectSource(u)).toBeNull();
  });
});

describe('htmlToText', () => {
  it('예제의 줄바꿈을 지키고 표·제목·엔티티를 글로 바꾼다', () => {
    const t = htmlToText('<h2>입력</h2><p>A&lt;B, A&amp;B&nbsp;</p><script>alert(1)</script><pre>1 2\n3 4\n</pre><table><tr><td>x</td><td>y</td></tr></table><p>' + 'Q'.repeat(400) + '</p>');
    expect(t).toContain('## 입력');
    expect(t).toContain('A<B, A&B');
    expect(t).toContain('```\n1 2\n3 4\n```');
    expect(t).toContain('| x | y');
    expect(t).not.toContain('alert');
    expect(t).not.toContain('QQQQ');
  });
});

describe('fetchSourceText', () => {
  const page = (html: string, status = 200) => async () => new Response(html, { status });

  it('백준 페이지에서 문제 부분만 읽는다', async () => {
    const html = `<html><head><title>1000번: A+B</title></head><body><nav>메뉴</nav><div id="problem_title">A+B</div>
      <section id="description"><div id="problem_description"><p>두 정수 A와 B를 입력받은 다음, A+B를 출력하는 프로그램을 작성하시오. 이 문장은 길이를 채우기 위한 설명이다. 입력의 첫째 줄에 A와 B가 주어진다. (0 &lt; A, B &lt; 10) 첫째 줄에 A+B를 출력한다.</p></div></section>
      <pre id="sample-input-1">1 2\n</pre><pre id="sample-output-1">3\n</pre><div id="source">출처</div><div id="problem_association">관련</div></body></html>`;
    const t = await fetchSourceText({ platform: 'boj', url: 'https://www.acmicpc.net/problem/1000', ref: '1000' }, page(html));
    expect(t).toContain('제목: 1000번: A+B');
    expect(t).toContain('```\n1 2\n```');
    expect(t).not.toContain('메뉴');
    expect(t).not.toContain('관련');
  });

  it('LeetCode는 GraphQL로 문제·예제·코드 틀을 읽는다', async () => {
    let body = '';
    const fake = async (url: string, init: RequestInit) => {
      expect(url).toBe('https://leetcode.com/graphql');
      body = String(init.body);
      return Response.json({
        data: {
          question: {
            title: 'Two Sum', isPaidOnly: false, content: '<p>Given an array of integers <code>nums</code>, return indices of the two numbers that add up to target.</p>',
            exampleTestcaseList: ['[2,7,11,15]\n9'], metaData: '{"name":"twoSum"}',
            codeSnippets: [{ langSlug: 'java', code: 'class Solution { public int[] twoSum(int[] nums, int target) {} }' }, { langSlug: 'python3', code: 'class Solution:\n    def twoSum(self, nums, target): pass' }],
          },
        },
      });
    };
    const t = await fetchSourceText({ platform: 'leetcode', url: 'https://leetcode.com/problems/two-sum/', ref: 'two-sum' }, fake);
    expect(JSON.parse(body)).toMatchObject({ variables: { titleSlug: 'two-sum' } });
    expect(t).toContain('제목: Two Sum');
    expect(t).toContain('[2,7,11,15]\n9');
    expect(t).toContain('def twoSum');
  });

  it('유료 문제·자동 수집 차단·연결 실패는 붙여 넣기로 안내한다', async () => {
    const leetPaid = async () => Response.json({ data: { question: { title: 'x', isPaidOnly: true, content: null, exampleTestcaseList: [], metaData: null, codeSnippets: [] } } });
    const cases: [Parameters<typeof fetchSourceText>[0], Parameters<typeof fetchSourceText>[1]][] = [
      [{ platform: 'leetcode', url: 'https://leetcode.com/problems/x/', ref: 'x' }, leetPaid],
      [{ platform: 'codeforces', url: 'https://codeforces.com/problemset/problem/4/A', ref: '4A' }, page('<html><head><title>Just a moment...</title></head></html>', 403)],
      [{ platform: 'codeforces', url: 'https://codeforces.com/problemset/problem/4/A', ref: '4A' }, page('<html><head><title>Just a moment...</title></head><body>' + 'x'.repeat(500) + '</body></html>')],
      [{ platform: 'boj', url: 'https://www.acmicpc.net/problem/1', ref: '1' }, async () => { throw new TypeError('network'); }],
      [{ platform: 'boj', url: 'https://www.acmicpc.net/problem/1', ref: '1' }, page('<html><body>짧음</body></html>')],
    ];
    for (const [src, f] of cases) {
      const e = await reject(fetchSourceText(src, f));
      expect(e.code).toBe('fetch_failed');
      expect(e.message).toContain('붙여 넣어');
    }
    expect((await reject(fetchSourceText({ platform: 'boj', url: 'https://www.acmicpc.net/problem/99999', ref: '99999' }, page('', 404)))).code).toBe('not_found');
  });
});

describe('toDraft', () => {
  it('함수형 예제를 케이스로 바꾸고 출처를 남긴다', () => {
    const d = toDraft(extracted(), source);
    expect(d).toMatchObject({ title: '완주하지 못한 선수', mode: 'function', params: ['participant', 'completion'], timeLimitMs: 10_000, language: 'python', source });
    expect(d.cases).toEqual([{ id: 'ex1', args: ['["leo", "kiki"]', '["kiki"]'], stdin: '', expected: '"leo"', hidden: false }]);
    expect(d.starterCode.python).toBe('def solution(participant, completion):\n    return ""\n');
  });

  it('매개변수 수가 다르거나 JSON이 아닌 예제는 빼고 알린다', () => {
    const d = toDraft(extracted({ examples: [{ args: ['[1]'], stdin: '', expected: '1' }, { args: ['[1]', 'nope'], stdin: '', expected: '1' }, { args: ['[1]', '[2]'], stdin: '', expected: '3' }] }), source);
    expect(d.cases.map((c) => c.args)).toEqual([['[1]', '[2]']]);
    expect(d.notes.at(-1)).toContain('2개는 뺐어요');
  });

  it('입출력형은 입력 끝에 줄바꿈을 붙이고 시간 제한을 1~10초로 맞춘다', () => {
    const d = toDraft(extracted({ mode: 'stdin', params: ['ignored'], examples: [{ args: [], stdin: '1 2', expected: '3' }], timeLimitMs: 500, javaStarter: '', pythonStarter: '' }), { platform: 'boj', url: null, ref: '1000' });
    expect(d.params).toEqual([]);
    expect(d.cases[0]).toMatchObject({ stdin: '1 2\n', expected: '3' });
    expect(d.timeLimitMs).toBe(1000);
    expect(d.starterCode.java).toContain('static void main');
    expect(toDraft(extracted({ timeLimitMs: 60_000 }), source).timeLimitMs).toBe(10_000);
  });

  it('문제가 아니거나 매개변수를 알아보지 못하면 거절한다', () => {
    expect(() => toDraft(extracted({ isProblem: false }), source)).toThrow(ImportError);
    expect(() => toDraft(extracted({ params: ['bad name'] }), source)).toThrow('매개변수');
    expect(() => toDraft(extracted({ params: [] }), source)).toThrow('매개변수');
  });

  it('예제가 없으면 직접 더하라고 알린다', () => {
    expect(toDraft(extracted({ examples: [] }), source).notes).toContain('예제를 찾지 못했어요. 문제 화면에서 케이스를 직접 더해 주세요.');
  });
});

describe('createImporter', () => {
  it('본문이 있으면 링크를 읽지 않고 출처로만 남긴다', async () => {
    const seen: string[] = [];
    const importer = createImporter(
      async (text, hint) => {
        seen.push(text, hint.platform);
        return extracted({ platform: 'other', problemRef: '' });
      },
      async () => {
        throw new Error('링크를 읽으면 안 됩니다');
      },
    );
    const d = await importer.parse({ url: 'https://www.acmicpc.net/problem/1000', text: '문제 본문' });
    expect(seen).toEqual(['문제 본문', 'boj']);
    expect(d.source).toEqual({ platform: 'boj', url: 'https://www.acmicpc.net/problem/1000', ref: '1000' });
    // 모르는 사이트 링크와 본문: 모델이 본 플랫폼, 링크는 그대로
    const other = await importer.parse({ url: 'https://example.com/p/1', text: '문제 본문' });
    expect(other.source).toEqual({ platform: 'other', url: 'https://example.com/p/1', ref: '' });
  });

  it('지원하지 않는 링크만 오면 붙여 넣기로 안내한다', async () => {
    const importer = createImporter(async () => extracted());
    const e = await reject(importer.parse({ url: 'https://example.com/p/1' }));
    expect(e).toMatchObject({ status: 400, code: 'unsupported_url' });
  });
});

describe('Codex 문제 가져오기', () => {
  const cfg = { apiKey: 'test-only', model: 'gpt-6.2-sol' };
  it('전용 인증값은 헤더에만 넣고 기존 프록시의 JSON 응답을 검사한다', async () => {
    const extract = codexExtractor(cfg, async (url, init) => {
      expect(url).toBe('https://ocp-codex.simplyimg.com/ask');
      expect(init.redirect).toBe('manual');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-only');
      const body = JSON.parse(String(init.body));
      expect(body.model).toBe(cfg.model);
      expect(body.prompt).toContain('원문 끝');
      expect(body.prompt.length).toBeLessThan(52_000);
      expect(body.prompt).not.toContain(cfg.apiKey);
      return Response.json({ answer: JSON.stringify(extracted()) });
    });
    expect(await extract('가'.repeat(39_995) + '원문 끝', source)).toEqual(extracted());
  });
  it('프록시 리디렉션을 따라가지 않고 가져오기를 중단한다', async () => {
    const extract = codexExtractor(cfg, async () => Response.redirect('https://example.com/other', 307));
    expect(await reject(extract('문제', source))).toMatchObject({ status: 502, code: 'import_failed' });
  });
  it.each([429, 503])('대기열이 가득 찬 경우 재시도를 안내한다 (%i)', async (status) => {
    const extract = codexExtractor(cfg, async () => new Response(null, { status }));
    expect(await reject(extract('문제', source))).toMatchObject({ status: 503, code: 'import_busy' });
  });
  it.each(['{}', 'invalid', '{"isProblem":true}'])('형식이 잘못된 응답으로 초안을 만들지 않는다 (%s)', async (answer) => {
    const extract = codexExtractor(cfg, async () => Response.json({ answer }));
    expect(await reject(extract('문제', source))).toMatchObject({ status: 502, code: 'import_failed' });
  });
});
