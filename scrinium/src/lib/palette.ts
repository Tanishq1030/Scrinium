export interface FuzzyMatch {
  score: number;
  indices: number[];
}

export interface HighlightSegment {
  text: string;
  match: boolean;
}

function isBoundaryChar(char: string | undefined): boolean {
  return char === undefined || !/[a-z0-9]/i.test(char);
}

function isCamelBoundary(text: string, index: number): boolean {
  if (index <= 0) return false;
  const prev = text[index - 1];
  const current = text[index];
  return (
    /[a-z0-9]/.test(prev) && /[A-Z]/.test(current)
  );
}

/**
 * Case-insensitive subsequence match used by the command palette and quick
 * open. Whitespace in the query is ignored so "tog term" and "togterm" both
 * match "Toggle Terminal". Returns null when any query character is missing.
 */
export function fuzzyMatch(query: string, target: string): FuzzyMatch | null {
  const needle = query.replace(/\s+/g, "").toLowerCase();
  if (!needle) return { score: 0, indices: [] };

  const haystack = target.toLowerCase();
  const indices: number[] = [];
  let cursor = 0;
  let score = 0;
  let lastMatch = -1;

  for (let i = 0; i < needle.length; i++) {
    const char = needle[i];
    const found = haystack.indexOf(char, cursor);
    if (found === -1) return null;

    indices.push(found);
    score += 1;

    if (found === lastMatch + 1) {
      score += 6;
    } else if (lastMatch >= 0) {
      score -= Math.min(4, (found - lastMatch - 1) * 0.5);
    }
    if (found === 0) {
      score += 8;
    } else if (isBoundaryChar(target[found - 1])) {
      score += 4;
    } else if (isCamelBoundary(target, found)) {
      score += 3;
    }

    lastMatch = found;
    cursor = found + 1;
  }

  // Prefer tighter, shorter targets when the match quality is otherwise equal.
  score += Math.max(0, 12 - target.length) * 0.05;
  return { score, indices };
}

/** Split text into alternating plain/matched segments for highlighting. */
export function splitHighlight(
  text: string,
  indices: number[]
): HighlightSegment[] {
  if (indices.length === 0 || text.length === 0) {
    return [{ text, match: false }];
  }
  const matched = new Set(indices);
  const segments: HighlightSegment[] = [];
  let start = 0;
  let current = matched.has(0);
  for (let i = 1; i <= text.length; i++) {
    const next = i < text.length ? matched.has(i) : !current;
    if (next !== current || i === text.length) {
      segments.push({ text: text.slice(start, i), match: current });
      start = i;
      current = next;
    }
  }
  return segments;
}
