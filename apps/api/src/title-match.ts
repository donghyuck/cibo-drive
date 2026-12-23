// Conservative cross-language discovery. Keep exact filename and title matches
// ahead of these candidates. Never translate dates, model numbers or versions.
const terms = [
  ['인공지능', 'ai'], ['에이아이', 'ai'], ['엔지니어링', 'engineering'],
  ['엔지니어', 'engineer'], ['핸드북', 'handbook'], ['머신러닝', 'machinelearning'],
  ['딥러닝', 'deeplearning'], ['데이터베이스', 'database'], ['아키텍처', 'architecture'],
] as const;

export function titleKey(text:string) {
  let key=text.normalize('NFC').toLowerCase().replace(/[\s'’‘ʼ＇.:()/_–—-]+/gu,'');
  for(const [ko,en] of terms) key=key.replaceAll(ko,en);
  return key.replace(/engineer(?:ing|s)/g,'engineer');
}

// Only trusted SQL identifiers and constant translations are interpolated.
// The caller passes user text separately as a bound parameter.
export function titleKeySql(column:string, keepWords=false) {
  // Broad discovery can ignore spaces. Identity checks need word boundaries.
  let key=keepWords
    ? `regexp_replace(translate(lower(normalize(${column},NFC)),'''’‘ʼ＇',''),'[[:space:].:()/_–—-]+',' ','g')`
    : `regexp_replace(lower(normalize(${column},NFC)), '[[:space:]''’‘ʼ＇.:()/_–—-]+','','g')`;
  for(const [ko,en] of terms) key=`replace(${key},'${ko}','${en}')`;
  return `regexp_replace(${key},'engineer(ing|s)','engineer','g')`;
}

export function discoveryKey(query:string) {
  const key=titleKey(query);
  return !/\d/u.test(query) && /[a-z가-힣]{2}/u.test(key) ? key : null;
}

// catalog_rev_no guards against using the previous edition's metadata.
export function currentTitles(file:string) {
  return `SELECT title FROM doc_artcl_txt catalog
    CROSS JOIN LATERAL (
      SELECT catalog.catalog_json->'bibliography'->>'title' AS title
      UNION ALL
      SELECT jsonb_array_elements_text(catalog.catalog_json->'bibliography'->'titleAliases')
    ) titles
    WHERE catalog.artcl_idntfr=${file}.artcl_idntfr
      AND catalog.catalog_rev_no=${file}.cn_ver_no AND title IS NOT NULL`;
}
