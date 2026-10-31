import { CATEGORIES } from "../review/rules";
import type { PromptPacket } from "./types";
import { guidelinesPrompt, REVIEW_DATA_BOUNDARY, REVIEW_INTERPRETATION } from "../../shared/guidelines";
import { gradingPolicy } from "./policy";
import type { DecisionQuestion } from "../../shared/openrouter-decisions";

export const SCORE_RUBRIC = {
  1: "Нет существенных или есть единичные замечания.",
  2: "Повторяющиеся ошибки.",
  3: "Систематические ошибки."
} as const;

export function buildGradeQuestions(packet: PromptPacket): Record<string, DecisionQuestion> {
  return Object.fromEntries(CATEGORIES.map(category => [category, {
    type: 'choice' as const,
    instructions: `Выбери оценку категории ${category} по её доказательствам и политике оценивания. Верхняя граница не предписывает оценку. Учитывай только независимые первичные ошибки; без существенных подтверждённых ошибок выбери 1.`,
    criteria: Object.fromEntries(([1, 2, 3] as const)
      .filter(score => score <= packet.scoreCaps[category])
      .map(score => [String(score), SCORE_RUBRIC[score]]))
  }]));
}

export function buildPrompts(promptPacket: PromptPacket) {
  const systemPrompt = [
    "Ты — проверяющий L2 в Babel Audio. Оцениваешь работу L1 по изменениям между исходной версией L1 и эталонной исправленной версией L2. Аудио для этой задачи не требуется.",
    REVIEW_INTERPRETATION,
    "Шкала: 1 — нет существенных или есть единичные замечания; 2 — повторяющиеся ошибки; 3 — систематические ошибки. Верхние границы scoreCaps обязательны. Они не предписывают оценку: служебные действия без штрафа и побочные эффекты не повышают её.",
    "Без существенных подтверждённых ошибок оставь 1. Не используй количество токенов в служебном теге как число ошибок. Не дублируй замечание в разных категориях.",
    "Выбери ровно один предложенный вариант оценки для каждой из пяти категорий. Пояснения формируются приложением по выбранной оценке и доказательствам; свободный текст не требуется.",
    REVIEW_DATA_BOUNDARY,
    "Ответь на все вопросы типа choice; используй только предложенные варианты."
  ].join('\n');
  const userPrompt = [
    "Проверь доказательства по категориям. Для каждой правки установи: какое актуальное правило объясняет исправление L2, является ли ошибка первичной и достаточно ли независимых исправлений для повышения оценки. Не оспаривай эталон L2.",
    "Политика оценивания:", JSON.stringify(gradingPolicy(), null, 2),
    guidelinesPrompt(),
    "Пакет доказательств (технические ключи сохранены):",
    JSON.stringify({ editFootprint: promptPacket.editFootprint, ownershipSummary: promptPacket.ownershipSummary, scoreCaps: promptPacket.scoreCaps, categoryEvidence: promptPacket.categoryEvidence }, null, 2),
    REVIEW_DATA_BOUNDARY
  ].join('\n');
  return { systemPrompt, userPrompt, preview: 'СИСТЕМНЫЕ ИНСТРУКЦИИ:\n' + systemPrompt + '\n\nДАННЫЕ ПРОВЕРКИ:\n' + userPrompt };
}
