/** Never hide earlier history behind an empty or ambiguous default run. */
export function defaultAttempt(rows: readonly { id: number; status: string; trades: number }[]): number | null {
  const active = rows.filter(row => row.status === 'active');
  return active.length === 1 && active[0].trades > 0 ? active[0].id : null;
}
