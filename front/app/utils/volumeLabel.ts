import { L } from "@/i18n";

/**
 * Volumes are usually imported from files named like "Title 6 - Release.epub"
 * or "第6卷". When a project lacks the first volumes, numbering by position
 * calls the 6th volume "卷 3", which contradicts its own title. Prefer the
 * number the name carries and fall back to position only when there is none.
 */
const EXPLICIT_PATTERNS: RegExp[] = [
  /第\s*(\d{1,4})\s*[卷巻册冊集部]/,
  /(?:^|[^a-z])(?:vol(?:ume)?|v)\.?\s*(\d{1,4})(?![\d])/i,
  /(\d{1,4})\s*[卷巻册冊]/,
];

export function parseVolumeNumber(name: string): number | null {
  // NFKC folds full-width digits ("６") into ASCII.
  const text = name.normalize("NFKC");
  for (const pattern of EXPLICIT_PATTERNS) {
    const match = text.match(pattern);
    if (match) return Number(match[1]);
  }
  // Fallback: the last stand-alone number that is not glued to Latin letters
  // (skips "x264", "R18") and is not a year.
  const candidates = Array.from(text.matchAll(/(?<![A-Za-z\d.])(\d{1,3})(?![A-Za-z\d.])/g))
    .map((match) => Number(match[1]))
    .filter((value) => value > 0);
  return candidates.length > 0 ? candidates[candidates.length - 1] : null;
}

/** Short label for a volume: "第 6 卷" / "Vol. 6" from its name, else "第 3 本" / "Book 3" by position. */
export function volumeLabel(name: string, index: number): string {
  const parsed = parseVolumeNumber(name);
  return parsed !== null ? L("第 {n} 卷", "Vol. {n}", { n: parsed }) : L("第 {n} 本", "Book {n}", { n: index + 1 });
}
