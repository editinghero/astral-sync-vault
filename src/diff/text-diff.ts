export type DiffOpType = "equal" | "add" | "del";

export interface DiffLine {
  type: DiffOpType;
  text: string;
  leftLineNo: number | null;
  rightLineNo: number | null;
}

export interface ThreeWayMergeResult {
  mergedText: string;
  hasConflict: boolean;
  conflictCount: number;
  tooLarge?: boolean;
  stats: {
    localChangedLines: number;
    remoteChangedLines: number;
    replacedRatio: number;
  };
}

const MAX_DIFF_LINES = 8000;

export function splitLinesPreserve(text: string): string[] {
  if (text.length === 0) return [];
  return text.split(/\r?\n/);
}

/**
 * Compact LCS-based line diff (with common prefix/suffix trimming so large
 * edits with small changed windows stay fast and low-memory on mobile).
 */
export function computeLineDiff(leftText: string, rightText: string): DiffLine[] {
  const a = splitLinesPreserve(leftText);
  const b = splitLinesPreserve(rightText);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  const out: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    out.push({ type: "equal", text: a[i], leftLineNo: i + 1, rightLineNo: i + 1 });
  }

  if (midA.length === 0 && midB.length === 0) {
    // unchanged
  } else if (midA.length * midB.length > MAX_DIFF_LINES * MAX_DIFF_LINES / 4) {
    // Fallback for very large changed regions: show whole mid hunk cleanly
    for (let i = 0; i < midA.length; i++) {
      out.push({ type: "del", text: midA[i], leftLineNo: prefix + i + 1, rightLineNo: null });
    }
    for (let j = 0; j < midB.length; j++) {
      out.push({ type: "add", text: midB[j], leftLineNo: null, rightLineNo: prefix + j + 1 });
    }
  } else {
    const n = midA.length;
    const m = midB.length;
    // DP table using Uint32Array rows for compact memory
    const dp: Uint32Array[] = new Array(n + 1);
    for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        out.push({
          type: "equal",
          text: midA[i],
          leftLineNo: prefix + i + 1,
          rightLineNo: prefix + j + 1,
        });
        i++;
        j++;
      } else if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) {
        out.push({
          type: "del",
          text: midA[i],
          leftLineNo: prefix + i + 1,
          rightLineNo: null,
        });
        i++;
      } else {
        out.push({
          type: "add",
          text: midB[j],
          leftLineNo: null,
          rightLineNo: prefix + j + 1,
        });
        j++;
      }
    }
  }

  const tailStartA = a.length - suffix;
  const tailStartB = b.length - suffix;
  for (let i = 0; i < suffix; i++) {
    out.push({
      type: "equal",
      text: a[tailStartA + i],
      leftLineNo: tailStartA + i + 1,
      rightLineNo: tailStartB + i + 1,
    });
  }
  return out;
}

export function formatUnifiedDiff(leftText: string, rightText: string): string {
  const ops = computeLineDiff(leftText, rightText);
  return ops
    .map((op) => {
      if (op.type === "equal") return `  ${op.text}`;
      if (op.type === "del") return `- ${op.text}`;
      return `+ ${op.text}`;
    })
    .join("\n");
}

interface EditSpan {
  baseStart: number; // inclusive index in baseLines
  baseEnd: number; // exclusive index in baseLines
  replacement: string[];
}

function extractEditSpans(baseLines: string[], targetLines: string[]): EditSpan[] {
  const ops = computeLineDiff(baseLines.join("\n"), targetLines.join("\n"));
  const spans: EditSpan[] = [];
  let bi = 0;
  let current: EditSpan | null = null;
  for (const op of ops) {
    if (op.type === "equal") {
      if (current) {
        spans.push(current);
        current = null;
      }
      bi++;
    } else if (op.type === "del") {
      if (!current) current = { baseStart: bi, baseEnd: bi, replacement: [] };
      current.baseEnd++;
      bi++;
    } else {
      if (!current) current = { baseStart: bi, baseEnd: bi, replacement: [] };
      current.replacement.push(op.text);
    }
  }
  if (current) spans.push(current);
  return spans;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function spansOverlap(a: EditSpan, b: EditSpan): boolean {
  // Two pure insertions at the exact same base offset overlap unless identical.
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
    return a.baseStart === b.baseStart;
  }
  if (a.baseStart === a.baseEnd) {
    return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  }
  if (b.baseStart === b.baseEnd) {
    return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  }
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

export function estimateReplacedRatio(oldText: string, newText: string): number {
  const oldLines = splitLinesPreserve(oldText);
  const newLines = splitLinesPreserve(newText);
  if (oldLines.length === 0) return 0;
  const ops = computeLineDiff(oldText, newText);
  let removed = 0;
  for (const op of ops) if (op.type === "del") removed++;
  return removed / Math.max(1, Math.max(oldLines.length, newLines.length));
}

export function threeWayMerge(
  baseText: string,
  localText: string,
  remoteText: string,
  labels?: { localLabel?: string; remoteLabel?: string },
): ThreeWayMergeResult {
  const localLabel = labels?.localLabel ?? "THIS DEVICE";
  const remoteLabel = labels?.remoteLabel ?? "REMOTE";

  // Fast paths
  if (localText === remoteText) {
    return {
      mergedText: localText,
      hasConflict: false,
      conflictCount: 0,
      stats: { localChangedLines: 0, remoteChangedLines: 0, replacedRatio: 0 },
    };
  }
  if (localText === baseText) {
    return {
      mergedText: remoteText,
      hasConflict: false,
      conflictCount: 0,
      stats: {
        localChangedLines: 0,
        remoteChangedLines: splitLinesPreserve(remoteText).length,
        replacedRatio: estimateReplacedRatio(baseText, remoteText),
      },
    };
  }
  if (remoteText === baseText) {
    return {
      mergedText: localText,
      hasConflict: false,
      conflictCount: 0,
      stats: {
        localChangedLines: splitLinesPreserve(localText).length,
        remoteChangedLines: 0,
        replacedRatio: estimateReplacedRatio(baseText, localText),
      },
    };
  }

  const baseLines = splitLinesPreserve(baseText);
  const localLines = splitLinesPreserve(localText);
  const remoteLines = splitLinesPreserve(remoteText);

  if (
    baseLines.length > MAX_DIFF_LINES ||
    localLines.length > MAX_DIFF_LINES ||
    remoteLines.length > MAX_DIFF_LINES
  ) {
    return {
      mergedText: [
        `<<<<<<< ${localLabel}`,
        localText,
        "=======",
        remoteText,
        `>>>>>>> ${remoteLabel}`,
      ].join("\n"),
      hasConflict: true,
      conflictCount: 1,
      tooLarge: true,
      stats: {
        localChangedLines: localLines.length,
        remoteChangedLines: remoteLines.length,
        replacedRatio: 1,
      },
    };
  }

  const localSpans = extractEditSpans(baseLines, localLines);
  const remoteSpans = extractEditSpans(baseLines, remoteLines);

  const localChangedLines = localSpans.reduce(
    (acc, s) => acc + Math.max(s.baseEnd - s.baseStart, s.replacement.length),
    0,
  );
  const remoteChangedLines = remoteSpans.reduce(
    (acc, s) => acc + Math.max(s.baseEnd - s.baseStart, s.replacement.length),
    0,
  );

  const out: string[] = [];
  let conflictCount = 0;
  let bi = 0;
  let li = 0;
  let ri = 0;

  while (li < localSpans.length || ri < remoteSpans.length) {
    const ls = localSpans[li];
    const rs = remoteSpans[ri];

    if (ls && (!rs || (ls.baseEnd < rs.baseStart && !spansOverlap(ls, rs)))) {
      while (bi < ls.baseStart) out.push(baseLines[bi++]);
      out.push(...ls.replacement);
      bi = ls.baseEnd;
      li++;
      continue;
    }

    if (rs && (!ls || (rs.baseEnd < ls.baseStart && !spansOverlap(ls, rs)))) {
      while (bi < rs.baseStart) out.push(baseLines[bi++]);
      out.push(...rs.replacement);
      bi = rs.baseEnd;
      ri++;
      continue;
    }

    // Overlapping spans: coalesce connected overlapping spans from both sides
    let regionStart = Math.min(ls.baseStart, rs.baseStart);
    let regionEnd = Math.max(ls.baseEnd, rs.baseEnd);
    const groupLocal: EditSpan[] = [];
    const groupRemote: EditSpan[] = [];

    let progressed = true;
    while (progressed) {
      progressed = false;
      while (li < localSpans.length) {
        const s = localSpans[li];
        const touches =
          s.baseStart === s.baseEnd
            ? s.baseStart >= regionStart && s.baseStart <= regionEnd
            : s.baseStart < regionEnd || (regionStart === regionEnd && s.baseStart === regionStart);
        if (groupLocal.length === 0 || touches) {
          groupLocal.push(s);
          regionStart = Math.min(regionStart, s.baseStart);
          regionEnd = Math.max(regionEnd, s.baseEnd);
          li++;
          progressed = true;
        } else {
          break;
        }
      }
      while (ri < remoteSpans.length) {
        const s = remoteSpans[ri];
        const touches =
          s.baseStart === s.baseEnd
            ? s.baseStart >= regionStart && s.baseStart <= regionEnd
            : s.baseStart < regionEnd || (regionStart === regionEnd && s.baseStart === regionStart);
        if (groupRemote.length === 0 || touches) {
          groupRemote.push(s);
          regionStart = Math.min(regionStart, s.baseStart);
          regionEnd = Math.max(regionEnd, s.baseEnd);
          ri++;
          progressed = true;
        } else {
          break;
        }
      }
    }

    while (bi < regionStart) out.push(baseLines[bi++]);

    const applyGroup = (group: EditSpan[]): string[] => {
      const res: string[] = [];
      let cur = regionStart;
      for (const s of group) {
        while (cur < s.baseStart) res.push(baseLines[cur++]);
        res.push(...s.replacement);
        cur = s.baseEnd;
      }
      while (cur < regionEnd) res.push(baseLines[cur++]);
      return res;
    };

    const localRegion = applyGroup(groupLocal);
    const remoteRegion = applyGroup(groupRemote);

    if (arraysEqual(localRegion, remoteRegion)) {
      out.push(...localRegion);
    } else {
      conflictCount++;
      out.push(`<<<<<<< ${localLabel}`);
      out.push(...localRegion);
      out.push("=======");
      out.push(...remoteRegion);
      out.push(`>>>>>>> ${remoteLabel}`);
    }
    bi = regionEnd;
  }

  while (bi < baseLines.length) out.push(baseLines[bi++]);

  return {
    mergedText: out.join("\n"),
    hasConflict: conflictCount > 0,
    conflictCount,
    stats: {
      localChangedLines,
      remoteChangedLines,
      replacedRatio: Math.max(
        estimateReplacedRatio(baseText, localText),
        estimateReplacedRatio(baseText, remoteText),
      ),
    },
  };
}
