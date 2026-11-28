const sentenceEnd = /[。！？!?\n]/u;
const closingMark = /[」』）】〉》〕〗〙〛”’]/u;

function isNaturalBoundary(characters: string[], end: number): boolean {
  let index = end - 1;
  while (index >= 0 && closingMark.test(characters[index])) index--;
  return index >= 0 && sentenceEnd.test(characters[index]);
}

/** Split an already validated passage. Offsets refer to the original UTF-16 text. */
export function splitAnalysisText(text: string, maxLength: number, maxChunks: number) {
  const characters = Array.from(text);
  const chunks: { text: string; start: number; end: number }[] = [];
  let offset = 0;
  for (let start = 0; start < characters.length; ) {
    const hardEnd = Math.min(start + maxLength, characters.length);
    let end = hardEnd;
    if (end < characters.length) {
      const remainingSlots = maxChunks - chunks.length - 1;
      const earliestEnd = Math.max(start + 1, characters.length - remainingSlots * maxLength);
      // Keep closing quotation marks with their sentence when the budget allows.
      while (
        end >= earliestEnd &&
        (closingMark.test(characters[end]) || !isNaturalBoundary(characters, end))
      ) end--;
      if (end < earliestEnd) end = hardEnd;
    }
    const chunk = characters.slice(start, end).join("");
    chunks.push({ text: chunk, start: offset, end: offset + chunk.length });
    offset += chunk.length;
    start = end;
  }
  return chunks;
}
