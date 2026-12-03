import { deriveCatalog } from './document-catalog.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitPassages, type Segment } from './passages.js';

test('preserves page, paragraph, line ranges and EPUB anchor across Unicode splits', () => {
  const segments: Segment[] = [
    {
      unit: 'page',
      start: 5,
      end: 5,
      text: '가'.repeat(600) + '\n\n' + '나'.repeat(700),
    },
    { unit: 'paragraph', start: 12, end: 12, text: '문서 문단' },
    {
      unit: 'line',
      start: 9,
      end: 11,
      text: '첫 줄\n' + '나'.repeat(1000) + '\n끝 줄',
    },
    {
      unit: 'chapter',
      start: 3,
      end: 3,
      chapterTitle: '차례',
      href: 'c.xhtml#x',
      text: '😀'.repeat(801),
    },
  ];
  const result = splitPassages(segments);
  assert.deepEqual(result, splitPassages(segments));
  for (const [index, source] of segments.entries()) {
    const pieces = result.filter((p) => p.segment === index);
    assert.equal(pieces.map((p) => p.text).join(''), source.text);
    for (const p of pieces) {
      const size = Array.from(p.text).length;
      assert.ok(size <= 800);
      assert.equal(
        Array.from(source.text)
          .slice(p.offset, p.offset + size)
          .join(''),
        p.text,
      );
      if (source.unit !== 'line')
        assert.deepEqual(
          { ...p, text: source.text, offset: 0 },
          { ...source, segment: index, offset: 0 },
        );
    }
  }
  assert.equal(result[0].text.length, 602);
  assert.deepEqual(
    result.filter((p) => p.unit === 'line').map((p) => [p.start, p.end]),
    [
      [9, 10],
      [10, 11],
    ],
  );
  assert.deepEqual(splitPassages([]), []);
});

test('catalog keywords favor recurring body terms over title, attribution, and book matter', () => {
  const name = '갈대밭의 관찰자 (J. T. Example) (sample-source.sk, library-source.org).epub';
  const metadata = {author:'J. T. Example',documentTitle:'갈대밭의 관찰자'};
  const filler = '하고, 무슨, 뭐니, 별로, 아무, 하지, 하지만, 가지고, 거기, 기분, 사실, 머리. ';
  const chapters = [
    {title:'작가 소개',text:'번역 번역 번역 소개 소개 후기 翻譯 翻譯 Example Example Example sample-source.sk. 출판사: 출판문화.'},
    {title:'첫날',text:'도시 생활은 빠르게 변한다. 세대 갈등 사이에서 사람들은 연대를 찾는다. 관찰자는 도시 생활을 지켜보았다.'},
    {title:'두 번째 날',text:'세대 갈등을 풀려면 대화가 필요하다. 이곳의 도시 생활은 세대 갈등과 연대라는 주제를 보여준다.'},
    {title:'세 번째 날',text:'도시 생활과 고립을 이야기한다. 세대 갈등은 연대를 요구한다. 전에 나는 관찰자였고 내가 알던 도시도 변했다.'},
  ];
  const samples = chapters.map(({title,text},index)=>({
    segment:index,
    part:{unit:'chapter' as const,start:index+1,end:index+1,chapterTitle:title,text:index===0?text:filler+filler+text,...metadata},
  }));
  const result = deriveCatalog(name,samples,[]);
  assert.ok(result.keywords.includes('도시 생활'),result.keywords.join(', '));
  assert.ok(result.keywords.includes('세대 갈등'),result.keywords.join(', '));
  for (const noise of ['갈대밭의','관찰자','example','번역','소개','후기','翻譯','sample-source','출판문화','하고','무슨','뭐니','별로','아무','하지','하지만','가지고','거기','기분','사실','머리']) {
    assert.ok(!result.keywordKeys.some(key=>key.includes(noise.toLowerCase())),result.keywords.join(', '));
  }
  assert.equal(new Set(result.keywordKeys).size,result.keywordKeys.length);
  assert.ok(!result.keywordKeys.includes('갈등과'));
});

test('book matter alone does not produce filler and operator phrases are retained', () => {
  const front = [{segment:0,part:{unit:'chapter' as const,start:1,end:1,
    chapterTitle:'판권',text:'작가 소개 번역 翻譯 후기 example.org'}}];
  assert.deepEqual(deriveCatalog('빈 자료.epub',front,[]).keywords,[]);
  const source = [{segment:0,part:{unit:'paragraph' as const,start:1,end:1,
    text:'교육 서비스에서 읽는 사람이 접근 절차를 따릅니다.'}}];
  const definition={id:'education_plan',name:'교육 기획',description:'교육 내용',terms:['교육 서비스'],active:true};
  assert.ok(deriveCatalog('교육 서비스.md',source,[definition]).keywords.includes('교육 서비스'));
});
