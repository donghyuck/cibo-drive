// Only use fields in the authorized workbook and issue. Never promote an
// inferred feature or shared parent to a verified WBS assignment.
export function identifiers(text: string) {
  const codes = new Set<string>();
  const upper = text
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[‐‑–—]/g, '-');
  for (const m of upper.matchAll(
    /(?<![A-Z0-9])((?:SFR|NFR|REQ|FR|SER|PER|UI|SCR|CMP|BO|FO|ADM|USR)-(?:[가-힣A-Z]+-)?)(\d{2,6}(?:-\d+)*)(?![A-Z0-9-])/g,
  )) {
    const [, prefix, n] = m;
    codes.add(prefix + n);
    if (n.includes('-')) continue;
    let last = Number(n);
    const tail = upper.slice(m.index! + m[0].length);
    for (const token of tail.matchAll(/([·,~–-])\s*(\d{2,6})(?![A-Z0-9-])/g)) {
      if (
        token.index !== 0 &&
        !/^[·,~\d\s-]+$/.test(tail.slice(0, token.index))
      )
        break;
      if (token[2].length !== n.length) break;
      const end = Number(token[2]),
        range = /[~-]/.test(token[1]);
      if (range && (end < last || end - last > 30)) break;
      for (let i = range ? last : end; i <= end; i++)
        codes.add(prefix + String(i).padStart(n.length, '0'));
      last = end;
    }
  }
  return [...codes];
}

const key = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^가-힣a-z0-9]/gu, '');
const families: [string, RegExp][] = [
  ['이상치 처리', /이상치|이상응답|비정상응답/],
  ['교육 전후 진단', /(교육|과정)(전후|사전사후)진단/],
  ['진단 결과', /진단결과|결과조회팝업/],
  ['자기개발계획', /자기개발계획|idp/],
  ['메뉴 구조', /메뉴구조|대메뉴|메뉴경로/],
  ['화면 설계', /화면정의서|화면설계|디자인시안|시안c/],
  ['메인 화면', /메인화면|메인페이지|대시보드형?메인|메인대시보드/],
];
export function features(text: string) {
  const normalized = key(text);
  return families
    .filter(([, pattern]) => pattern.test(normalized))
    .map(([name]) => name);
}
export function issueSignals(title: string, description: string) {
  const summary = description
    .split(/##\s*Summary/i)
    .pop()!
    .split(/\n##/)[0];
  const focus = title + ' ' + summary.slice(0, 400);
  const primary = features(title);
  // A page's widgets or navigation targets are not its implementation scope.
  const surfaceOnly =
    /캐릭터|말풍선|아이콘|배너|색상/.test(title) &&
    !/(디자인|시안|레이아웃)/.test(title);
  return {
    ids: identifiers(title + '\n' + description),
    features: surfaceOnly ? [] : primary.length ? primary : features(focus),
    focus: key(focus),
  };
}

export type IssueSignals = ReturnType<typeof issueSignals>;
export function taskSignals(
  name: string,
  description: string,
  feature?: string,
) {
  const signal = issueSignals(name, description);
  return {
    ...signal,
    features: features(name + ' ' + description),
    feature: key(feature ?? ''),
  };
}
export function suggest(
  task: ReturnType<typeof taskSignals>,
  issue: IssueSignals,
) {
  const ids = issue.ids.filter((id) => task.ids.includes(id));
  const namespaces = new Set(task.ids.map((id) => id.split('-')[0]));
  const conflict = [...namespaces].some(
    (prefix) =>
      issue.ids.some((id) => id.startsWith(prefix + '-')) &&
      !ids.some((id) => id.startsWith(prefix + '-')),
  );
  if (conflict) return { match: 'conflict', overlap: [] as string[] };
  if (ids.length)
    return {
      match: ids.every((id) => /^(?:UI|SCR|CMP|BO|FO|ADM|USR)-/.test(id))
        ? 'screen'
        : 'identifier',
      overlap: ids,
    };
  if (task.feature.length >= 4 && issue.focus.includes(task.feature))
    return { match: 'feature', overlap: [task.feature] };
  const common = issue.features.filter((f) => task.features.includes(f));
  if (common.length)
    return {
      match: common.some((f) => !['화면 설계', '메뉴 구조'].includes(f))
        ? 'feature'
        : 'scope',
      overlap: common,
    };
  if (
    issue.features.includes('메인 화면') &&
    task.features.includes('화면 설계')
  )
    return { match: 'scope', overlap: ['메인 화면 → 화면 설계'] };
}
