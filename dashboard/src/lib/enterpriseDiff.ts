/** Bounded line diff for knowledge revision comparison (no external dependency). */

export type DiffKind = "same" | "add" | "remove";

export interface DiffLine {
  kind: DiffKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffGap {
  kind: "gap";
  count: number;
}

export type DiffRow = DiffLine | DiffGap;

export interface DiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
}

const MAX_LCS_CELLS = 400_000;
const MAX_DIFF_LINES = 5_000;

function splitLines(text: string): string[] {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return normalized ? normalized.split("\n") : [];
}

function fallbackDiff(a: string[], b: string[]): DiffResult {
  const lines: DiffLine[] = [];
  a.forEach((text, index) => lines.push({ kind: "remove", text, oldLine: index + 1, newLine: null }));
  b.forEach((text, index) => lines.push({ kind: "add", text, oldLine: null, newLine: index + 1 }));
  return { lines, added: b.length, removed: a.length, truncated: true };
}

/**
 * Compare two text revisions line by line.
 *
 * The DP table is capped for very large documents; those fall back to a
 * clearly marked whole-block replacement rather than allocating unbounded
 * memory in the browser.
 */
export function diffLines(before: string, after: string): DiffResult {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return fallbackDiff(a, b);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix
    && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if ((midA.length + 1) * (midB.length + 1) > MAX_LCS_CELLS) return fallbackDiff(a, b);

  const m = midA.length;
  const n = midB.length;
  const width = n + 1;
  const dp = new Uint32Array((m + 1) * (n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i * width + j] = midA[i] === midB[j]
        ? dp[(i + 1) * width + j + 1]! + 1
        : Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
    }
  }
  const lines: DiffLine[] = [];
  for (let k = 0; k < prefix; k += 1) {
    lines.push({ kind: "same", text: a[k]!, oldLine: k + 1, newLine: k + 1 });
  }
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && midA[i] === midB[j]) {
      lines.push({ kind: "same", text: midA[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      i += 1;
      j += 1;
    } else if (j >= n || (i < m && dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!)) {
      lines.push({ kind: "remove", text: midA[i]!, oldLine: prefix + i + 1, newLine: null });
      i += 1;
    } else {
      lines.push({ kind: "add", text: midB[j]!, oldLine: null, newLine: prefix + j + 1 });
      j += 1;
    }
  }
  for (let k = 0; k < suffix; k += 1) {
    lines.push({
      kind: "same",
      text: a[a.length - suffix + k]!,
      oldLine: a.length - suffix + k + 1,
      newLine: b.length - suffix + k + 1,
    });
  }
  return {
    lines,
    added: lines.filter((line) => line.kind === "add").length,
    removed: lines.filter((line) => line.kind === "remove").length,
    truncated: false,
  };
}

/** Keep changed lines plus a small context window; collapse unchanged runs. */
export function compactDiffLines(lines: readonly DiffLine[], context = 2): DiffRow[] {
  const keep = new Set<number>();
  const radius = Math.max(0, Math.min(20, Math.trunc(context)));
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let cursor = Math.max(0, index - radius); cursor <= Math.min(lines.length - 1, index + radius); cursor += 1) {
      keep.add(cursor);
    }
  });
  const rows: DiffRow[] = [];
  let gap = 0;
  lines.forEach((line, index) => {
    if (keep.has(index)) {
      if (gap > 0) {
        rows.push({ kind: "gap", count: gap });
        gap = 0;
      }
      rows.push(line);
    } else {
      gap += 1;
    }
  });
  if (gap > 0) rows.push({ kind: "gap", count: gap });
  return rows;
}

export function isDiffGap(row: DiffRow): row is DiffGap {
  return row.kind === "gap";
}
