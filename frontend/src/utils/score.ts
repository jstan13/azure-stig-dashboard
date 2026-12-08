/** Percent of `numerator` in `denominator`, truncated to 0.1; 100 only when exact. */
export function percentFloor(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0;
  if (numerator >= denominator) return 100;
  return Math.floor((numerator * 1000) / denominator) / 10;
}

/** Display text for a score; never rounds a score below 100 up to 100. */
export function formatScore(score: number): string {
  if (!(score > 0)) return '0';
  if (score >= 100) return '100';
  return String(Math.min(99.9, Math.floor(score * 10) / 10));
}
