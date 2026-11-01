import type { RowValidationResult } from "./types";

function hasBalancedPairs(text: string, openChar: string, closeChar: string): boolean {
  let depth = 0;
  for (const char of text) {
    if (char === openChar) {
      depth += 1;
    } else if (char === closeChar) {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
    }
  }
  return depth === 0;
}

const TAG_TOKENS = /\{[^{}]*\}|\[[^[\]]*\]|<[^<>]*>/g;

function tokenizeWords(text: string): string[] {
  return text.toLocaleLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? [];
}

function tokenizeTranscriptWords(text: string): string[] {
  return tokenizeWords(text.replace(TAG_TOKENS, " "));
}

const NUMBER_WORDS = new Set([
  "ноль",
  "нуль",
  "один",
  "одна",
  "одно",
  "одни",
  "два",
  "две",
  "три",
  "четыре",
  "пять",
  "шесть",
  "семь",
  "восемь",
  "девять",
  "десять",
  "одиннадцать",
  "двенадцать",
  "тринадцать",
  "четырнадцать",
  "пятнадцать",
  "шестнадцать",
  "семнадцать",
  "восемнадцать",
  "девятнадцать",
  "двадцать",
  "тридцать",
  "сорок",
  "пятьдесят",
  "шестьдесят",
  "семьдесят",
  "восемьдесят",
  "девяносто",
  "сто",
  "двести",
  "триста",
  "четыреста",
  "пятьсот",
  "шестьсот",
  "семьсот",
  "восемьсот",
  "девятьсот",
  "тысяча",
  "тысячи",
  "тысяч",
  "миллион",
  "миллиона",
  "миллионов",
  "первый",
  "первого",
  "первом",
  "первым",
  "второй",
  "второго",
  "втором",
  "вторым",
  "третий",
  "третьего",
  "третьем",
  "третьим",
  "четвертый",
  "четвертого",
  "пятый",
  "пятого",
  "десятый",
  "десятого",
  "минус",
  "плюс",
  "процент",
  "процента",
  "процентов"
]);

function normalizeComparableToken(token: string): string {
  return token.toLocaleLowerCase().replace(/ё/gu, "е");
}

function isNumericToken(token: string): boolean {
  return /^[+-]?\d+(?:[.,:/-]\d+)*(?:-?[а-яё]+)?%?$/iu.test(token);
}

function isNumberLikeToken(token: string): boolean {
  const normalized = normalizeComparableToken(token);
  return isNumericToken(normalized) || NUMBER_WORDS.has(normalized);
}

function tokensMatchExceptNumericNormalization(originalTokens: string[], rewrittenTokens: string[]): boolean {
  const originalComparable = originalTokens.map(normalizeComparableToken);
  const rewrittenComparable = rewrittenTokens.map(normalizeComparableToken);
  if (JSON.stringify(originalComparable) === JSON.stringify(rewrittenComparable)) {
    return true;
  }

  const originalWithoutNumbers = originalComparable.filter((token) => !isNumberLikeToken(token));
  const rewrittenWithoutNumbers = rewrittenComparable.filter((token) => !isNumberLikeToken(token));
  if (JSON.stringify(originalWithoutNumbers) !== JSON.stringify(rewrittenWithoutNumbers)) {
    return false;
  }

  return originalComparable.length !== originalWithoutNumbers.length ||
    rewrittenComparable.length !== rewrittenWithoutNumbers.length;
}

function levenshteinDistance(left: string, right: string): number {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const matrix: number[][] = Array.from({ length: rows }, () => Array.from({ length: cols }, () => 0));

  for (let row = 0; row < rows; row += 1) {
    matrix[row][0] = row;
  }
  for (let col = 0; col < cols; col += 1) {
    matrix[0][col] = col;
  }

  for (let row = 1; row < rows; row += 1) {
    for (let col = 1; col < cols; col += 1) {
      const cost = left[row - 1] === right[col - 1] ? 0 : 1;
      matrix[row][col] = Math.min(
        matrix[row - 1][col] + 1,
        matrix[row][col - 1] + 1,
        matrix[row - 1][col - 1] + cost
      );
    }
  }

  return matrix[left.length][right.length];
}

function fail(originalText: string, warning: string): RowValidationResult {
  return {
    acceptedText: originalText,
    status: "failed",
    warnings: [warning]
  };
}

/** Accepts the trimmed model text unless it is structurally broken; drift is reported as warnings only. */
export function validateRewrittenRow(original: string, rewrittenText: string): RowValidationResult {
  const trimmed = rewrittenText.trim();

  if (!trimmed) {
    return fail(original, "empty_output");
  }

  if (trimmed.includes("\n")) {
    return fail(original, "newline_drift");
  }

  if (
    !hasBalancedPairs(trimmed, "[", "]") ||
    !hasBalancedPairs(trimmed, "{", "}") ||
    !hasBalancedPairs(trimmed, "(", ")")
  ) {
    return fail(original, "bracket_imbalance");
  }

  // `n` quotes split the text into `n + 1` pieces, so an even piece count means an unpaired quote.
  if (trimmed.split("\"").length % 2 === 0) {
    return fail(original, "quote_imbalance");
  }

  if (trimmed === original) {
    return { acceptedText: trimmed, status: "unchanged", warnings: [] };
  }

  const warnings: string[] = [];
  if (JSON.stringify(original.match(TAG_TOKENS) ?? []) !== JSON.stringify(trimmed.match(TAG_TOKENS) ?? [])) {
    warnings.push("tag_drift");
  }

  if (!tokensMatchExceptNumericNormalization(tokenizeTranscriptWords(original), tokenizeTranscriptWords(trimmed))) {
    warnings.push("word_drift");
  }

  const isLongRow = original.length > 20;
  if (
    isLongRow &&
    (trimmed.length > original.length * 3 + 40 || trimmed.length < Math.max(1, original.length * 0.2))
  ) {
    warnings.push("length_drift");
  }

  const distanceRatio = levenshteinDistance(original, trimmed) / Math.max(original.length, trimmed.length, 1);
  const originalTokens = new Set(tokenizeWords(original));
  const rewrittenTokens = new Set(tokenizeWords(trimmed));
  const sharedTokenCount = Array.from(originalTokens).filter((token) => rewrittenTokens.has(token)).length;
  const overlapRatio =
    originalTokens.size === 0 && rewrittenTokens.size === 0 ? 1 : sharedTokenCount / Math.max(originalTokens.size, 1);
  if (isLongRow && (distanceRatio > 0.85 || overlapRatio < 0.35)) {
    warnings.push("edit_distance_drift");
  }

  if (distanceRatio > 0.6) {
    warnings.push("large_edit_distance");
  }

  if (trimmed.length !== original.length) {
    warnings.push("length_delta");
  }

  return {
    acceptedText: trimmed,
    status: "rewritten",
    warnings
  };
}
