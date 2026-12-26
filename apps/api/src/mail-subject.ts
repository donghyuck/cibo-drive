// Match only envelopes already selected by the mailbox, label and date scope.
// Never use a generic reply word as a reason to open a message.
const generic = new Set([
  '메일',
  '이메일',
  '관련',
  '요청',
  '회신',
  '답장',
  '전달',
  '공유',
  '건',
  '관련건',
  '답변',
  '회신메일',
  '요청메일',
  'reply',
  're',
  'fw',
  'fwd',
  'email',
  'mail',
  'request',
  'response',
]);
const normalize = (text: string) => text.normalize('NFC').toLowerCase();
const compact = (text: string) => normalize(text).replace(/\s/gu, '');
function words(text: string) {
  return [
    ...new Set(
      (normalize(text).match(/[\p{L}\p{N}]+/gu) ?? []).filter(
        (t) => t.length >= 2 && !generic.has(t),
      ),
    ),
  ];
}
function contains(subject: string, token: string) {
  // Tokens are letters and numbers only. Avoid partial Latin matches such as
  // "SSO" in "lesson", but allow Korean suffixes on a product name.
  return /^[a-z0-9]+$/.test(token)
    ? new RegExp('(?:^|[^a-z0-9])' + token + '(?:$|[^a-z0-9])').test(subject)
    : subject.includes(token);
}
export function rankedMail<T extends { subject: string }>(
  messages: T[],
  terms: string[],
) {
  const clues = terms
    .map((t) => ({ literal: compact(t), parts: words(t) }))
    .filter((c) => c.parts.length > 0);
  return messages
    .map((message) => {
      const subject = normalize(message.subject);
      const squeezed = compact(subject);
      let score = 0;
      for (const { literal, parts } of clues) {
        const all = parts.every((t) => contains(subject, t));
        const literalHit =
          squeezed.includes(literal) &&
          (!/^[a-z0-9]+$/.test(literal) || contains(subject, literal));
        if (literalHit || all) score += parts.length * 2 + Number(literalHit);
      }
      return { message, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.message);
}
