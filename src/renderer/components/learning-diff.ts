export type DiffLine = { text: string; changed?: boolean; index?: number };
export type DiffResult = { before: DiffLine[]; after: DiffLine[]; count: number };

function splitLines(value: string): string[] {
  return value.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function learningDiffLines(before: string, after: string): DiffResult {
  const left = splitLines(before), right = splitLines(after);
  const beforeLines: DiffLine[] = [], afterLines: DiffLine[] = [];
  const counts = new Map<string, { left: number[]; right: number[] }>();
  left.forEach((text, index) => { const entry = counts.get(text) ?? { left: [], right: [] }; entry.left.push(index); counts.set(text, entry); });
  right.forEach((text, index) => { const entry = counts.get(text) ?? { left: [], right: [] }; entry.right.push(index); counts.set(text, entry); });
  const candidates = [...counts.values()].filter(item => item.left.length === 1 && item.right.length === 1)
    .map(item => [item.left[0], item.right[0]] as const).sort((a, b) => a[0] - b[0]);
  const tails: number[] = [], previous: number[] = [];
  candidates.forEach((pair, index) => {
    let low = 0, high = tails.length;
    while (low < high) { const middle = (low + high) >>> 1; if (candidates[tails[middle]][1] < pair[1]) low = middle + 1; else high = middle; }
    previous[index] = low ? tails[low - 1] : -1;
    tails[low] = index;
  });
  const anchors: (readonly [number, number])[] = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]) anchors.push(candidates[index]);
  anchors.reverse();
  let leftStart = 0, rightStart = 0, count = 0;
  const addRange = (leftEnd: number, rightEnd: number) => {
    while (leftStart < leftEnd && rightStart < rightEnd && left[leftStart] === right[rightStart]) {
      beforeLines.push({ text: left[leftStart++] }); afterLines.push({ text: right[rightStart++] });
    }
    let leftMiddleEnd = leftEnd, rightMiddleEnd = rightEnd;
    while (leftMiddleEnd > leftStart && rightMiddleEnd > rightStart && left[leftMiddleEnd - 1] === right[rightMiddleEnd - 1]) { leftMiddleEnd--; rightMiddleEnd--; }
    if (leftStart < leftMiddleEnd || rightStart < rightMiddleEnd) {
      const index = count++;
      const append = (output: DiffLine[], lines: string[], start: number, end: number) => {
        if (start === end) output.push({ text: '', changed: true, index });
        else for (let position = start; position < end; position++) output.push({ text: lines[position], changed: true, index: position === start ? index : undefined });
      };
      append(beforeLines, left, leftStart, leftMiddleEnd);
      append(afterLines, right, rightStart, rightMiddleEnd);
    }
    for (let position = leftMiddleEnd; position < leftEnd; position++) beforeLines.push({ text: left[position] });
    for (let position = rightMiddleEnd; position < rightEnd; position++) afterLines.push({ text: right[position] });
    leftStart = leftEnd; rightStart = rightEnd;
  };
  for (const [leftIndex, rightIndex] of anchors) {
    addRange(leftIndex, rightIndex);
    beforeLines.push({ text: left[leftIndex] }); afterLines.push({ text: right[rightIndex] });
    leftStart = leftIndex + 1; rightStart = rightIndex + 1;
  }
  addRange(left.length, right.length);
  return { before: beforeLines, after: afterLines, count };
}
