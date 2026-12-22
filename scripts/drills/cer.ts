// Character error rate for drill reports: NFKC, lowercase, punctuation and symbols removed, spaces ignored.
// Matches the normalization of semaje-stt's evals closely enough for a pass/fail sanity check, not for publishing.
export const norm = (t: string) => t.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, '')
export function cer(ref: string, hyp: string): number {
  const a = [...norm(ref)], b = [...norm(hyp)]
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return a.length ? prev[b.length] / a.length : 0
}
