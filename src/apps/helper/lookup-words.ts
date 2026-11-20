/** How the lookup compares words: in the rules search and when it decides whether a Wikipedia title is about the selection. */

export const MIN_STEM_CHARS = 4;

/** Written variants that must tokenise alike: composed letters, plain hyphens, no stress marks or soft hyphens. */
export function normalizeText(text: string): string {
  return text.normalize("NFC").replace(/[\u2010\u2011]/g, "-").replace(/[\u0301\u00AD]/g, "");
}

const VOWEL = /[аеиоуыэюя]/;
const PERFECTIVE_GERUND = /(?:ившись|ывшись|ивши|ывши|ив|ыв|(?<=[ая])(?:вшись|вши|в))$/;
const REFLEXIVE = /(?:ся|сь)$/;
const ADJECTIVE = /(?:ими|ыми|его|ого|ему|ому|ее|ие|ые|ое|ей|ий|ый|ой|ем|им|ым|ом|их|ых|ую|юю|ая|яя|ою|ею)$/;
const PARTICIPLE = /(?:ивш|ывш|ующ|(?<=[ая])(?:ем|нн|вш|ющ|щ))$/;
const VERB = /(?:ейте|уйте|ила|ыла|ена|ите|или|ыли|ило|ыло|ено|ует|уют|ены|ить|ыть|ишь|ей|уй|ил|ыл|им|ым|ен|ят|ит|ыт|ую|ю|(?<=[ая])(?:ете|йте|ешь|нно|ла|на|ли|ем|ло|но|ет|ют|ны|ть|й|л|н))$/;
const NOUN = /(?:иями|ями|ами|ией|иям|ием|иях|ев|ов|ие|ье|еи|ии|ей|ой|ий|ям|ем|ам|ом|ах|ях|ию|ью|ия|ья|а|е|и|й|о|у|ы|ь|ю|я)$/;

/**
 * The Snowball stem of a lower-case Russian word with ё already written е; any other token is its own stem.
 * Endings are only removed after the word's first vowel, so short words keep their form.
 */
export function russianStem(word: string): string {
  if (word.length < MIN_STEM_CHARS || !/^[а-я]+$/.test(word)) return word;
  const firstVowel = word.search(VOWEL);
  if (firstVowel < 0) return word;
  const head = word.slice(0, firstVowel + 1);
  let rest = word.slice(firstVowel + 1);
  const cut = (ending: RegExp): boolean => {
    const shorter = rest.replace(ending, "");
    const removed = shorter !== rest;
    rest = shorter;
    return removed;
  };
  if (!cut(PERFECTIVE_GERUND)) {
    cut(REFLEXIVE);
    if (cut(ADJECTIVE)) cut(PARTICIPLE);
    else if (!cut(VERB)) cut(NOUN);
  }
  cut(/и$/);
  // -ост/-ость goes only when it lies in R2: after the second vowel-then-consonant step of the word.
  const derivational = /ость?$/.exec(rest);
  if (derivational) {
    const r1 = /[аеиоуыэюя][^аеиоуыэюя]/.exec(word);
    const r2 = r1 ? /[аеиоуыэюя][^аеиоуыэюя]/.exec(word.slice(r1.index + 2)) : null;
    if (r1 && r2 && head.length + derivational.index >= r1.index + 2 + r2.index + 2) rest = rest.slice(0, derivational.index);
  }
  if (cut(/ейше?$/) || !cut(/ь$/)) rest = rest.replace(/нн$/, "н");
  return head + rest;
}

/** Edits (insert, delete, replace, swap of neighbours) between two words, or `max + 1` when there are more than `max`. */
export function editDistance(left: string, right: string, max: number): number {
  if (Math.abs(left.length - right.length) > max) return max + 1;
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: right.length + 1 }, (_, column) => column);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    let smallest = row;
    for (let column = 1; column <= right.length; column++) {
      const same = left[row - 1] === right[column - 1];
      let cost = Math.min(previous[column] + 1, current[column - 1] + 1, previous[column - 1] + (same ? 0 : 1));
      if (row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) {
        cost = Math.min(cost, beforePrevious[column - 2] + 1);
      }
      current.push(cost);
      smallest = Math.min(smallest, cost);
    }
    if (smallest > max) return max + 1;
    beforePrevious = previous;
    previous = current;
  }
  return Math.min(previous[right.length], max + 1);
}

export type Piece = { key: string; start: number; end: number; part: boolean };

/**
 * The words of a text as search keys: lower case, ё as е, hyphens dropped (so `всё-таки`, `все-таки` and
 * `всетаки` share one key). Each part of a hyphenated word follows it as a `part`.
 */
export function pieces(text: string): Piece[] {
  const found: Piece[] = [];
  const key = (word: string) => word.toLowerCase().replaceAll("ё", "е").replaceAll("-", "");
  for (const match of text.matchAll(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu)) {
    found.push({ key: key(match[0]), start: match.index, end: match.index + match[0].length, part: false });
    if (!match[0].includes("-")) continue;
    let offset = match.index;
    for (const part of match[0].split("-")) {
      found.push({ key: key(part), start: offset, end: offset + part.length, part: true });
      offset += part.length + 1;
    }
  }
  return found;
}

/**
 * Pronouns, prepositions, particles and conjunctions (ё as е). Rule prose is full of them, so they say nothing
 * about which rule a selection belongs to: the rules search never looks for them.
 */
export const STOP_WORDS: Record<string, true> = Object.fromEntries(
  [
    "я ты он она оно мы вы они меня мне тебя тебе нас нам вас вам его ее их ему ей им ими них него нее ней ним нему себя себе",
    "это этот эта эти этого этой этих тот та те то того той тех там тут",
    "в во на с со по к ко у за из от до для о об при про под над без между через перед",
    "и а но да нет не ни ну вот же ли бы как что так или если чтобы тоже также уже только даже"
  ].flatMap((line) => line.split(" ").map((word) => [word, true] as const))
);

const NAME_MIN_WORD_CHARS = 3;
const NAME_ONE_EDIT_CHARS = 4;
const NAME_TWO_EDIT_CHARS = 8;

/**
 * True when `candidate` (a Wikipedia title or "did you mean") is about `text`: every word of `text` of three
 * letters or more is among the candidate's words as written (case, е/ё and hyphens aside), by its stem, or as a
 * misspelling: one edit in a word of four letters or more, two (keeping the first letter) in one of eight or more.
 * The candidate may hold other words too, and two of its neighbours count as one word (`все таки` for `все-таки`).
 */
export function resembles(text: string, candidate: string): boolean {
  const asked = pieces(normalizeText(text)).filter((piece) => !piece.part).map((piece) => piece.key);
  const long = asked.filter((key) => key.length >= NAME_MIN_WORD_CHARS);
  const offered = pieces(normalizeText(candidate));
  const whole = offered.filter((piece) => !piece.part).map((piece) => piece.key);
  const known = [...offered.map((piece) => piece.key), ...whole.slice(1).map((key, index) => whole[index] + key)];
  // A selection of short words only ("чё") has nothing to be fuzzy about: it must be there as written.
  const wanted = long.length ? long : asked;
  return wanted.length > 0 && wanted.every((key) => {
    const maxEdits = key.length >= NAME_TWO_EDIT_CHARS ? 2 : key.length >= NAME_ONE_EDIT_CHARS ? 1 : 0;
    const stem = russianStem(key);
    return known.some((word) => {
      if (word === key) return true;
      if (!maxEdits) return false;
      const wordStem = russianStem(word);
      if (stem === wordStem) return true;
      // An inflected misspelling is compared by stem, when the stems are long enough to be misspelled at all.
      const byStem = Math.min(stem.length, wordStem.length) >= NAME_ONE_EDIT_CHARS ? editDistance(stem, wordStem, maxEdits) : maxEdits + 1;
      const edits = Math.min(editDistance(key, word, maxEdits), byStem);
      return edits === 1 || (edits === 2 && key[0] === word[0]);
    });
  });
}
