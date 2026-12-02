// Grades: 2 answers the question, 1 discusses its subject, 0 is unrelated.
// Vectors deliberately put a topical overview ahead of the direct answer.
export const passages = [
  { text: 'Recovery schedule overview.', vector: [1,0,0,0] },
  { text: '🧭 Recovery deadline: restore service within 37 minutes.', vector: [1,.12,0,0] },
  { text: 'Retry policy contents ............ 8', vector: [0,1,0,0] },
  { text: 'Retry interval and limit: wait 12 seconds and stop after four attempts.', vector: [0,1,.12,0] },
  { text: 'Acceptance checklist and references.', vector: [0,0,1,0] },
  { text: 'Acceptance threshold: zero errors in twelve consecutive requests.', vector: [.12,0,1,0] },
];

export const questions = [
  { question: 'recovery deadline minutes', vector: [1,0,0,0], grades: [1,2,0,0,0,0] },
  { question: 'retry interval limit', vector: [0,1,0,0], grades: [0,0,1,2,0,0] },
  { question: 'acceptance threshold errors', vector: [0,0,1,0], grades: [0,0,0,0,1,2] },
  { question: 'orbital trajectory', vector: [0,0,0,1], grades: [0,0,0,0,0,0] },
];

export function qualityMetrics(ids: number[], labels: number[]) {
  const grades = ids.slice(0, 5).map(id => labels[id]);
  const relevant = labels.filter(grade => grade > 0).length;
  const found = grades.filter(grade => grade > 0).length;
  const first = grades.indexOf(2);
  const dcg = (values: number[]) => values.reduce((sum, grade, i) =>
    sum + (2 ** grade - 1) / Math.log2(i + 2), 0);
  const ideal = dcg([...labels].sort((a,b) => b-a).slice(0,5));
  return {
    top1: Number(first === 0),
    precision: grades.length ? found / grades.length : 0,
    recall: relevant ? found / relevant : 0,
    mrr: first < 0 ? 0 : 1 / (first + 1),
    ndcg: ideal ? dcg(grades) / ideal : 0,
  };
}

// Offline baseline. Each retriever ranks the entire labelled corpus independently.
export function fusionBaseline(terms: string[], vector: number[]) {
  const scores = new Map<number, number>();
  const ranks = [
    passages.map(p => terms.filter(term => p.text.toLowerCase().includes(term)).length),
    passages.map(p => p.vector.reduce((sum,v,i) => sum + v * vector[i], 0) /
      (Math.hypot(...p.vector) * Math.hypot(...vector))),
  ];
  for (const ranking of ranks) {
    ranking.map((score,id) => ({score,id})).filter(r => r.score > 0)
      .sort((a,b) => b.score-a.score || a.id-b.id).forEach(({id},i) =>
        scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + i + 1)));
  }
  return [...scores].sort((a,b) => b[1]-a[1] || a[0]-b[0]).map(([id]) => id);
}
