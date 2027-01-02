import { core, input } from './rust-core.js';
import { z } from 'zod';
import { HttpError } from './drive-db.js';

export function parseIgnore(value: unknown) {
  const parsed = z.array(z.string().trim().max(2048)).max(100).safeParse(value);
  if (!parsed.success)
    throw new HttpError(400, '제외 규칙은 최대 100개까지 저장할 수 있습니다.');
  const rules = [
    ...new Set(parsed.data.filter(Boolean).map((r) => r.normalize('NFC'))),
  ];
  for (const rule of rules) {
    const parts = rule.replace(/^\//, '').replace(/\/$/, '').split('/');
    if (
      parts.length > 24 ||
      /[\\\x00-\x1f\x7f]/.test(rule) ||
      parts.some(
        (s) =>
          !s ||
          s === '.' ||
          s === '..' ||
          (s !== '**' && s.split('*').length > 2),
      ) ||
      parts.every((s) => s === '**' || s === '*')
    )
      throw new HttpError(
        400,
        '제외 경로와 와일드카드를 확인하세요. 전체 제외나 상위 경로는 사용할 수 없습니다.',
      );
  }
  return rules;
}

// Single names match at any depth. Paths with / are relative to the binding.
// One * per segment, ** as an entire segment. No user-supplied regex.
export function ignoreMatcher(rules: string[]) {
  if (core) {
    const wasm=core, suffix=rules.join('\n');
    return (path:string,folder:boolean)=>{
      const name=path.normalize('NFC');
      return !!input(wasm,name+suffix).ignored(Buffer.byteLength(name),Number(folder));
    };
  }
  const patterns = rules.map((rule) => {
    const dir = rule.endsWith('/');
    const key = dir ? rule.slice(0, -1) : rule;
    const parts = key.replace(/^\//, '').split('/');
    if (!key.includes('/')) parts.unshift('**');
    return { dir, parts };
  });
  return (path: string, folder: boolean) => {
    const names = path.normalize('NFC').split('/');
    if (names.some((s) => s.startsWith('.'))) return true;
    return patterns.some(({ dir, parts }) => {
      let reachable = new Set([0]);
      for (const part of parts) {
        const next = new Set<number>();
        if (part === '**') {
          for (let n = Math.min(...reachable); n <= names.length; n++)
            next.add(n);
        } else {
          const [pre, post] = part.split('*');
          for (const n of reachable) {
            const name = names[n];
            if (
              name !== undefined &&
              (post === undefined
                ? name === pre
                : name.length >= pre.length + post.length &&
                  name.startsWith(pre) &&
                  name.endsWith(post))
            )
              next.add(n + 1);
          }
        }
        if (!next.size) return false;
        reachable = next;
      }
      return [...reachable].some((n) => n < names.length || !dir || folder);
    });
  };
}
