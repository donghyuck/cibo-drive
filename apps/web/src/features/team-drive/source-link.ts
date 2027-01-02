export function parseSourceLink(query: URLSearchParams) {
  const id = query.get('file');
  if (!id) return { kind: 'none' } as const;
  const values = ['segment', 'offset', 'length'].map((k) => Number(query.get(k) ?? 0));
  if (
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
    !values.every((n) => Number.isSafeInteger(n) && n >= 0) ||
    values[0] > 8192
  ) {
    return { kind: 'invalid' } as const;
  }
  if (!['segment', 'offset', 'length', 'revision'].some((key) => query.has(key))) {
    return { kind: 'file', id } as const;
  }
  const [segment, offset, length] = values;
  const revision = Number(query.get('revision') ?? 0);
  return { kind: 'passage', id, segment, offset, length, revision } as const;
}
