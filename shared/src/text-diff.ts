export interface DiffSegment {
  value: string;
  added?: boolean;
  removed?: boolean;
}

export type CharDiffFn = (original: string, replacement: string) => DiffSegment[];

const MAX_DP_CELLS = 120_000;
const MAX_LOCAL_CHAR_LCS_CELLS = 180_000;
const MIN_PARA_SIMILARITY = 0.22;
const MIN_BLOCK_MERGE_SIMILARITY = 0.25;
const MAX_BLOCK_MERGE_CHARS = 3200;

/** 合并相邻同属性片段，减少 DOM 节点并保持输出干净 */
export function mergeDiffSegments(segments: DiffSegment[]): DiffSegment[] {
  const out: DiffSegment[] = [];
  for (const seg of segments) {
    if (!seg.value) continue;
    const prev = out[out.length - 1];
    if (prev && Boolean(prev.added) === Boolean(seg.added) && Boolean(prev.removed) === Boolean(seg.removed)) {
      prev.value += seg.value;
    } else {
      out.push({
        value: seg.value,
        ...(seg.added ? { added: true } : {}),
        ...(seg.removed ? { removed: true } : {}),
      });
    }
  }
  return out;
}

/** 构造中文友好的 2-gram 多重集，用于毫秒级段落相似度对齐 */
function buildBigrams(text: string): Map<string, number> {
  const compact = text.replace(/\s+/g, '');
  const map = new Map<string, number>();
  if (compact.length < 2) {
    if (compact.length === 1) map.set(compact, 1);
    return map;
  }
  for (let i = 0; i < compact.length - 1; i += 1) {
    const gram = compact.slice(i, i + 2);
    map.set(gram, (map.get(gram) ?? 0) + 1);
  }
  return map;
}

function bigramTotal(map: Map<string, number>): number {
  let sum = 0;
  for (const c of map.values()) sum += c;
  return sum;
}

function computeBigramDice(
  a: string,
  b: string,
  mapA: Map<string, number>,
  totalA: number,
  mapB: Map<string, number>,
  totalB: number,
): number {
  if (a === b) return 1;
  if (totalA === 0 || totalB === 0) return 0;
  let overlap = 0;
  const [small, large] = mapA.size <= mapB.size ? [mapA, mapB] : [mapB, mapA];
  for (const [gram, cnt] of small) {
    const other = large.get(gram);
    if (other) overlap += Math.min(cnt, other);
  }
  return (2 * overlap) / (totalA + totalB);
}

/**
 * 轻量字符级精确 LCS Diff（自动剥离公共前后缀，单段百字仅耗时 <0.3ms，零第三方依赖）。
 */
export function defaultCharDiff(original: string, replacement: string): DiffSegment[] {
  if (original === replacement) {
    return original ? [{ value: original }] : [];
  }
  if (!original) return [{ value: replacement, added: true }];
  if (!replacement) return [{ value: original, removed: true }];

  // 先剥离公共前缀与公共后缀，大幅缩小 DP 规模
  let prefix = 0;
  const minLen = Math.min(original.length, replacement.length);
  while (prefix < minLen && original.charCodeAt(prefix) === replacement.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    original.charCodeAt(original.length - 1 - suffix) ===
      replacement.charCodeAt(replacement.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  const head = original.slice(0, prefix);
  const tail = suffix > 0 ? original.slice(original.length - suffix) : '';
  const midA = original.slice(prefix, original.length - suffix);
  const midB = replacement.slice(prefix, replacement.length - suffix);

  const out: DiffSegment[] = [];
  if (head) out.push({ value: head });

  if (!midA && midB) {
    out.push({ value: midB, added: true });
  } else if (midA && !midB) {
    out.push({ value: midA, removed: true });
  } else if (midA && midB) {
    const aChars = Array.from(midA);
    const bChars = Array.from(midB);
    const m = aChars.length;
    const n = bChars.length;

    if (m * n > MAX_LOCAL_CHAR_LCS_CELLS) {
      out.push({ value: midA, removed: true }, { value: midB, added: true });
    } else {
      const cols = n + 1;
      const dp = new Uint32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i -= 1) {
        const rowOffset = i * cols;
        const nextRowOffset = (i + 1) * cols;
        for (let j = n - 1; j >= 0; j -= 1) {
          if (aChars[i] === bChars[j]) {
            dp[rowOffset + j] = (dp[nextRowOffset + j + 1] ?? 0) + 1;
          } else {
            const down = dp[nextRowOffset + j] ?? 0;
            const right = dp[rowOffset + j + 1] ?? 0;
            dp[rowOffset + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (aChars[i] === bChars[j]) {
          out.push({ value: aChars[i]! });
          i += 1;
          j += 1;
        } else {
          const down = dp[(i + 1) * cols + j] ?? 0;
          const right = dp[i * cols + (j + 1)] ?? 0;
          if (down >= right) {
            out.push({ value: aChars[i]!, removed: true });
            i += 1;
          } else {
            out.push({ value: bChars[j]!, added: true });
            j += 1;
          }
        }
      }
      while (i < m) {
        out.push({ value: aChars[i]!, removed: true });
        i += 1;
      }
      while (j < n) {
        out.push({ value: bChars[j]!, added: true });
        j += 1;
      }
    }
  }

  if (tail) out.push({ value: tail });
  return mergeDiffSegments(out);
}

function splitNonEmptyParagraphs(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

type ParaAlignOp =
  | { type: 'equal'; origIdx: number; newIdx: number }
  | { type: 'modify'; origIdx: number; newIdx: number }
  | { type: 'remove'; origIdx: number }
  | { type: 'add'; newIdx: number };

/**
 * 面向中文长篇小说润色与整章改写的「段落相似度对齐 + 段内逐字 Diff」算法：
 * 1. 先按 2-gram Dice 相似度全局对齐新旧段落，彻底解决整章润色时 diffLines 把原文全标红、新稿全标绿的问题；
 * 2. 未改动的段落保持原色不打扰阅读，仅修改数词的段落做精准段内红绿字级对比；
 * 3. 对相邻的拆段/并段块自动做局部字符级对比，保证单段拆双段或双段并一段也能看清增删细节。
 */
export function computeParagraphAlignedDiff(
  original: string,
  replacement: string,
  charDiffFn: CharDiffFn = defaultCharDiff,
): DiffSegment[] {
  const normOrig = original.replace(/\r\n/g, '\n');
  const normRepl = replacement.replace(/\r\n/g, '\n');

  if (normOrig === normRepl) {
    return normOrig ? [{ value: normOrig }] : [];
  }
  if (!normOrig.trim()) {
    return normRepl ? [{ value: normRepl, added: true }] : [];
  }
  if (!normRepl.trim()) {
    return normOrig ? [{ value: normOrig, removed: true }] : [];
  }

  // 单段选区直接走字符级 Diff，保留原样换行与标点
  if (!normOrig.includes('\n') && !normRepl.includes('\n')) {
    return mergeDiffSegments(charDiffFn(normOrig, normRepl));
  }

  const origParas = splitNonEmptyParagraphs(normOrig);
  const newParas = splitNonEmptyParagraphs(normRepl);
  const m = origParas.length;
  const n = newParas.length;

  if (m === 0) return [{ value: normRepl, added: true }];
  if (n === 0) return [{ value: normOrig, removed: true }];

  // 超大规模文档保护（超过 12 万格时退化为段级精确匹配，避免阻塞主线程）
  if (m * n > MAX_DP_CELLS) {
    return mergeDiffSegments([
      { value: origParas.join('\n\n'), removed: true },
      { value: '\n\n' },
      { value: newParas.join('\n\n'), added: true },
    ]);
  }

  const origBigrams = origParas.map((p) => buildBigrams(p));
  const origTotals = origBigrams.map((bm) => bigramTotal(bm));
  const newBigrams = newParas.map((p) => buildBigrams(p));
  const newTotals = newBigrams.map((bm) => bigramTotal(bm));

  const cols = n + 1;
  const score = new Float32Array((m + 1) * cols);
  // trace: 1 = pair(equal/modify), 2 = remove(orig), 3 = add(new)
  const trace = new Uint8Array((m + 1) * cols);

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOff = i * cols;
    const nextRowOff = (i + 1) * cols;
    const origText = origParas[i]!;
    const origBm = origBigrams[i]!;
    const origTot = origTotals[i]!;

    for (let j = n - 1; j >= 0; j -= 1) {
      const newText = newParas[j]!;
      let best = score[nextRowOff + j] ?? 0;
      let dir = 2; // remove orig[i]

      const addScore = score[rowOff + j + 1] ?? 0;
      if (addScore > best) {
        best = addScore;
        dir = 3; // add new[j]
      }

      const sim = computeBigramDice(origText, newText, origBm, origTot, newBigrams[j]!, newTotals[j]!);
      if (sim >= MIN_PARA_SIMILARITY) {
        const pairWeight = origText === newText ? 3.0 : sim * 2.4;
        const pairScore = (score[nextRowOff + j + 1] ?? 0) + pairWeight;
        if (pairScore >= best) {
          best = pairScore;
          dir = 1;
        }
      }

      score[rowOff + j] = best;
      trace[rowOff + j] = dir;
    }
  }

  const ops: ParaAlignOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const dir = trace[i * cols + j];
    if (dir === 1) {
      ops.push({
        type: origParas[i] === newParas[j] ? 'equal' : 'modify',
        origIdx: i,
        newIdx: j,
      });
      i += 1;
      j += 1;
    } else if (dir === 2) {
      ops.push({ type: 'remove', origIdx: i });
      i += 1;
    } else {
      ops.push({ type: 'add', newIdx: j });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'remove', origIdx: i });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'add', newIdx: j });
    j += 1;
  }

  // 输出对齐后的分段红绿对比，并对相邻拆段/并段区间做局部字级对比
  const segments: DiffSegment[] = [];
  const pushParaGap = () => {
    if (segments.length > 0) {
      segments.push({ value: '\n\n' });
    }
  };

  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx]!;
    if (op.type === 'equal') {
      pushParaGap();
      segments.push({ value: origParas[op.origIdx]! });
      idx += 1;
      continue;
    }
    if (op.type === 'modify') {
      pushParaGap();
      segments.push(...charDiffFn(origParas[op.origIdx]!, newParas[op.newIdx]!));
      idx += 1;
      continue;
    }

    // 收集一段连续的 remove / add 区间，检查是否属于「拆段或并段」改写
    const removedTexts: string[] = [];
    const addedTexts: string[] = [];
    while (idx < ops.length && (ops[idx]!.type === 'remove' || ops[idx]!.type === 'add')) {
      const cur = ops[idx]!;
      if (cur.type === 'remove') removedTexts.push(origParas[cur.origIdx]!);
      else if (cur.type === 'add') addedTexts.push(newParas[cur.newIdx]!);
      idx += 1;
    }

    if (removedTexts.length > 0 && addedTexts.length > 0) {
      const joinedRemoved = removedTexts.join('\n\n');
      const joinedAdded = addedTexts.join('\n\n');
      const bmA = buildBigrams(joinedRemoved);
      const bmB = buildBigrams(joinedAdded);
      const blockSim = computeBigramDice(
        joinedRemoved,
        joinedAdded,
        bmA,
        bigramTotal(bmA),
        bmB,
        bigramTotal(bmB),
      );
      if (
        blockSim >= MIN_BLOCK_MERGE_SIMILARITY &&
        joinedRemoved.length + joinedAdded.length <= MAX_BLOCK_MERGE_CHARS
      ) {
        pushParaGap();
        segments.push(...charDiffFn(joinedRemoved, joinedAdded));
        continue;
      }
    }

    for (const rText of removedTexts) {
      pushParaGap();
      segments.push({ value: rText, removed: true });
    }
    for (const aText of addedTexts) {
      pushParaGap();
      segments.push({ value: aText, added: true });
    }
  }

  return mergeDiffSegments(segments);
}
