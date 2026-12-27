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
  /** Changed rows inside a middle-folded block, when rendering is capped. */
  omittedChanges?: number;
}

export type DiffRow = DiffLine | DiffGap;

export interface DiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
  /** Changed lines omitted from a bounded fallback block-replacement view. */
  omitted?: number;
}

const MAX_LCS_CELLS = 400_000;
const MAX_DIFF_LINES = 5_000;
const MAX_FALLBACK_LINES_PER_SIDE = 200;
const COMPACT_RENDER_LIMIT = 200;
const COMPACT_RENDER_THRESHOLD = 600;

function splitLines(text: string): string[] {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return normalized ? normalized.split("\n") : [];
}

function fallbackDiff(
  a: string[],
  b: string[],
  prefix: number,
  suffix: number,
): DiffResult {
  const lines: DiffLine[] = [];
  for (let index = 0; index < prefix; index += 1) {
    lines.push({ kind: "same", text: a[index]!, oldLine: index + 1, newLine: index + 1 });
  }
  const oldEnd = a.length - suffix;
  const newEnd = b.length - suffix;
  const oldMiddle = oldEnd - prefix;
  const newMiddle = newEnd - prefix;
  const shownOld = Math.min(oldMiddle, MAX_FALLBACK_LINES_PER_SIDE);
  const shownNew = Math.min(newMiddle, MAX_FALLBACK_LINES_PER_SIDE);
  for (let index = prefix; index < prefix + shownOld; index += 1) {
    lines.push({ kind: "remove", text: a[index]!, oldLine: index + 1, newLine: null });
  }
  for (let index = prefix; index < prefix + shownNew; index += 1) {
    lines.push({ kind: "add", text: b[index]!, oldLine: null, newLine: index + 1 });
  }
  for (let index = 0; index < suffix; index += 1) {
    lines.push({
      kind: "same",
      text: a[oldEnd + index]!,
      oldLine: oldEnd + index + 1,
      newLine: newEnd + index + 1,
    });
  }
  return {
    lines,
    added: newMiddle,
    removed: oldMiddle,
    truncated: true,
    omitted: oldMiddle - shownOld + (newMiddle - shownNew),
  };
}

/**
 * Compare two text revisions line by line.
 *
 * A shared prefix/suffix is trimmed before sizing the DP table, so a large
 * unchanged document is not reported as a full rewrite. If the changed middle
 * still exceeds the bounds, it falls back to a clearly marked block
 * replacement rather than allocating unbounded memory in the browser.
 */
export function diffLines(before: string, after: string): DiffResult {
  const a = splitLines(before);
  const b = splitLines(after);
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
  if (
    midA.length > MAX_DIFF_LINES
    || midB.length > MAX_DIFF_LINES
    || (midA.length + 1) * (midB.length + 1) > MAX_LCS_CELLS
  ) {
    return fallbackDiff(a, b, prefix, suffix);
  }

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
  if (lines.length > COMPACT_RENDER_THRESHOLD && rows.length > COMPACT_RENDER_LIMIT) {
    const half = Math.floor((COMPACT_RENDER_LIMIT - 1) / 2);
    const omitted = rows.slice(half, rows.length - half);
    const omittedChanges = omitted.reduce(
      (total, row) => total + (isDiffGap(row) ? (row.omittedChanges ?? 0) : row.kind === "same" ? 0 : 1),
      0,
    );
    return [
      ...rows.slice(0, half),
      { kind: "gap", count: omitted.length, omittedChanges },
      ...rows.slice(rows.length - half),
    ];
  }
  return rows;
}

export function isDiffGap(row: DiffRow): row is DiffGap {
  return row.kind === "gap";
}
