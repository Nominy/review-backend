import { expect, test } from 'bun:test';
import { localReviewInputs, type LocalTemplate } from './local-decisions';
import { smokeState } from './smoke-state';

const comma = 'punctuation_formatting.zapyatye_u_mezhdometiy';
const terminal = 'punctuation_formatting.net_znaka_kontsa_segmenta';
const TEST_CATALOG: LocalTemplate[] = [
  { id: comma, title: 'Запятые у междометий', description: 'Пропущена запятая.', category: 'Punctuation & Formatting', priority: 90, plainEdits: ['insert-comma'] },
  { id: terminal, title: 'Нет знака конца сегмента', description: 'Добавлен знак конца сегмента.', category: 'Punctuation & Formatting', priority: 100, plainEdits: ['add-terminal'] },
  { id: 'punctuation.redundant_comma', title: 'Лишняя запятая', description: 'Удалена лишняя запятая.', category: 'Punctuation & Formatting', priority: 80, plainEdits: ['delete-comma'] },
  { id: 'tags_emphasis.punktuatsiya_v_skaz', title: 'Пунктуация в СКАЗ', description: 'Знаки внутри СКАЗ.', category: 'Tags & Emphasis', priority: 80 },
  { id: 'word_accuracy.omofon_nevernoe_slovo', title: 'Омофон / неверное слово', description: 'Заменено слово.', category: 'Word Accuracy', priority: 80 }
];

function review(before: string[], after: string[], templates: LocalTemplate[] | undefined = TEST_CATALOG) {
  const segments = (texts: string[]) => texts.map((text, i) => ({ id: `seg-${i}`, text,
    startTimeInSeconds: 3 * i, endTimeInSeconds: 3 * i + 1 }));
  return localReviewInputs({ reviewActionId: 'case-current', original: smokeState('case', 1, segments(before)),
    current: smokeState('case', 2, segments(after)), templates });
}

test('contract C-LOCAL-REVIEW-1: an internal insertion and a terminal insertion on one lane cannot exchange template sets', () => {
  const { questions, deterministic } = review(['Ах это ты.', 'Я отвечу'], ['Ах, это ты.', 'Я отвечу!']);
  expect(deterministic).toEqual([]); expect(questions).toHaveLength(2);
  const [internal, end] = questions;
  expect(internal.question.criteria).toHaveProperty('none');
  expect(Object.keys(internal.question.criteria)).toContain(comma);
  expect(Object.keys(internal.question.criteria)).not.toContain(terminal);
  expect(Object.keys(internal.question.criteria)).not.toContain('punctuation.redundant_comma');
  expect(Object.keys(end.question.criteria)).toContain(terminal);
  expect(Object.keys(end.question.criteria)).not.toContain(comma);
});

test('deleting a comma still admits redundant-comma feedback; markup and lexical changes keep the broad catalog', () => {
  const [removed] = review(['Он читал, и писал.'], ['Он читал и писал.']).questions;
  expect(Object.keys(removed.question.criteria)).toContain('punctuation.redundant_comma');
  const [tag] = review(['5 {СКАЗ: пять, рублей}.'], ['5 {СКАЗ: пять рублей}.']).questions;
  expect(Object.keys(tag.question.criteria)).toContain('tags_emphasis.punktuatsiya_v_skaz');
  const [lexical] = review(['Он тоже придёт.'], ['Он то же придёт.']).questions;
  expect(Object.keys(lexical.question.criteria)).toContain('word_accuracy.omofon_nevernoe_slovo');
});

test('two edits with identical template options remain distinguishable to a model that cannot read response keys', () => {
  const { questions } = review(['Ну вот.', 'Ах это ты!'], ['Ну, вот.', 'Ах, это ты!']);
  expect(questions).toHaveLength(2);
  const [a, b] = questions.map(item => item.question);
  expect(a.criteria).toEqual(b.criteria);
  expect(a.instructions).toContain('evidence["change_1"]'); expect(a.instructions).not.toContain('evidence["change_2"]');
  expect(b.instructions).toContain('evidence["change_2"]'); expect(b.instructions).not.toContain('evidence["change_1"]');
  expect(questions[0].evidence).toMatchObject({ L2: 'Ну, вот.' }); expect(questions[1].evidence).toMatchObject({ L2: 'Ах, это ты!' });
});

test('default local templates fall back cleanly when private template data is absent', () => {
  const prev = process.env.REVIEW_PRIVATE_DATA_DIR;
  process.env.REVIEW_PRIVATE_DATA_DIR = '__nonexistent_private_dir__';
  try {
    const { questions } = localReviewInputs({
      reviewActionId: 'case-current',
      original: smokeState('case', 1, [{ id: 'seg-0', text: 'Ах это ты.', startTimeInSeconds: 0, endTimeInSeconds: 1 }]),
      current: smokeState('case', 2, [{ id: 'seg-0', text: 'Ах, это ты.', startTimeInSeconds: 0, endTimeInSeconds: 1 }])
    });
    expect(questions).toHaveLength(1);
    expect(Object.keys(questions[0].question.criteria)).toContain('punctuation_formatting.generic_change');
  } finally {
    if (prev === undefined) delete process.env.REVIEW_PRIVATE_DATA_DIR;
    else process.env.REVIEW_PRIVATE_DATA_DIR = prev;
  }
});
