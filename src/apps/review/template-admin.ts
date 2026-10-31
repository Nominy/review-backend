import { writeFileSync } from "node:fs";
import { CATEGORIES } from "./rules";
import {
  getTemplateRegistry,
  readTemplateRegistryFiles,
  resetTemplateRegistryCache,
  validateTemplateId,
  validateTemplateRegistryFileData
} from "./template-registry";
import { config } from "../../config";
import {
  listPendingTemplateProposals,
  removePendingTemplateProposals
} from "./pending-template-proposals";
import type {
  CategoryName,
  PendingTemplateProposalQueueItem,
  TemplateDefinition,
  TemplateRegistryFile
} from "./types";

type TemplateFileWithMeta = TemplateRegistryFile & {
  fileName: string;
  filePath: string;
};

type SaveTemplateDraftCategoryInput = {
  category: string;
  fileVersion: number;
  defaultText: string;
  templates: TemplateDefinition[];
};

const CATEGORY_PREFIXES: Record<CategoryName, string> = {
  "Word Accuracy": "word_accuracy",
  "Timestamp Accuracy": "timestamp_accuracy",
  "Punctuation & Formatting": "punctuation_formatting",
  "Tags & Emphasis": "tags_emphasis",
  Segmentation: "segmentation"
};

const CYRILLIC_TO_LATIN: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  д: "d",
  е: "e",
  ё: "yo",
  ж: "zh",
  з: "z",
  и: "i",
  й: "y",
  к: "k",
  л: "l",
  м: "m",
  н: "n",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  у: "u",
  ф: "f",
  х: "kh",
  ц: "ts",
  ч: "ch",
  ш: "sh",
  щ: "shch",
  ъ: "",
  ы: "y",
  ь: "",
  э: "e",
  ю: "yu",
  я: "ya"
};

let writeQueue: Promise<unknown> = Promise.resolve();

function withWriteLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function withStatusCode(error: unknown, statusCode: number): Error & { statusCode: number } {
  const normalized = error instanceof Error ? error : new Error(String(error));
  return Object.assign(normalized, {
    statusCode:
      "statusCode" in normalized && Number.isInteger((normalized as { statusCode?: unknown }).statusCode)
        ? Number((normalized as { statusCode?: unknown }).statusCode)
        : statusCode
  });
}

function assertCategory(value: unknown): CategoryName {
  if (typeof value !== "string") {
    throw new Error("category must be a string.");
  }
  const trimmed = value.trim();
  if (!CATEGORIES.includes(trimmed as CategoryName)) {
    throw new Error(`category must be one of: ${CATEGORIES.join(", ")}`);
  }
  return trimmed as CategoryName;
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} must be a non-empty string.`);
  }
  return value.trim();
}

function assertPositiveInteger(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${field} must be a positive integer.`);
  }
  return parsed;
}

function sortTemplates(
  left: TemplateDefinition & { category?: CategoryName },
  right: TemplateDefinition & { category?: CategoryName }
): number {
  if (left.priority !== right.priority) {
    return right.priority - left.priority;
  }
  return left.id.localeCompare(right.id);
}

function normalizeTemplateFiles(files: TemplateFileWithMeta[]): TemplateFileWithMeta[] {
  const validatedFiles = files.map((file) => {
    const validated = validateTemplateRegistryFileData(file.fileName, {
      category: file.category,
      version: file.version,
      defaultText: file.defaultText,
      templates: file.templates
    });

    return {
      ...validated,
      fileName: file.fileName,
      filePath: file.filePath
    };
  });

  const seenCategories = new Set<CategoryName>();
  const seenIds = new Set<string>();

  for (const file of validatedFiles) {
    if (seenCategories.has(file.category)) {
      throw new Error(`Duplicate template file category: ${file.category}`);
    }
    seenCategories.add(file.category);

    for (const template of file.templates) {
      if (seenIds.has(template.id)) {
        throw new Error(`Duplicate template id: ${template.id}`);
      }
      seenIds.add(template.id);
    }
  }

  for (const category of CATEGORIES) {
    if (!seenCategories.has(category)) {
      throw new Error(`Missing template file for category: ${category}`);
    }
  }

  return validatedFiles;
}

function writeTemplateFiles(
  files: TemplateFileWithMeta[],
  categoriesToWrite?: Set<CategoryName>
): string {
  const normalizedFiles = normalizeTemplateFiles(files);

  for (const file of normalizedFiles) {
    if (categoriesToWrite && !categoriesToWrite.has(file.category)) {
      continue;
    }
    const sortedTemplates = [...file.templates].sort(sortTemplates);
    writeFileSync(
      file.filePath,
      `${JSON.stringify(
        {
          category: file.category,
          version: file.version,
          defaultText: file.defaultText,
          templates: sortedTemplates
        },
        null,
        2
      )}\n`,
      "utf8"
    );
  }

  resetTemplateRegistryCache();
  return getTemplateRegistry().registryVersion;
}

function findFileByCategory(files: TemplateFileWithMeta[], category: CategoryName): TemplateFileWithMeta {
  const file = files.find((item) => item.category === category);
  if (!file) {
    throw new Error(`Missing template file for category: ${category}`);
  }
  return file;
}

function transliterateChar(char: string): string {
  if (/[a-z0-9]/.test(char)) {
    return char;
  }
  if (char in CYRILLIC_TO_LATIN) {
    return CYRILLIC_TO_LATIN[char];
  }
  if (/\s/.test(char) || /[.,/#!$%^&*;:{}=\-`~()"'?<>@[\]+\\|]/.test(char)) {
    return "_";
  }
  const codePoint = char.codePointAt(0);
  if (typeof codePoint === "number") {
    return `u${codePoint.toString(16)}`;
  }
  return "_";
}

function slugifyName(name: string): string {
  const raw = Array.from(name.trim().toLowerCase())
    .map((char) => transliterateChar(char))
    .join("");

  return raw
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function buildTemplateId(category: CategoryName, name: string): string {
  const slug = slugifyName(name);
  if (!slug) {
    throw new Error("name does not produce a usable template id. Use at least one letter or number.");
  }
  return validateTemplateId(
    `${CATEGORY_PREFIXES[category]}.${slug}`,
    "generated template id"
  );
}

function getNextPriority(file: TemplateFileWithMeta): number {
  if (!file.templates.length) {
    return 100;
  }
  return Math.min(...file.templates.map((template) => template.priority)) - 1;
}

function cloneTemplateFiles(): TemplateFileWithMeta[] {
  return readTemplateRegistryFiles().map((file) => ({
    ...file,
    templates: file.templates.map((template) => ({ ...template }))
  }));
}

function findTemplateById(
  files: TemplateFileWithMeta[],
  templateId: string
): { file: TemplateFileWithMeta; template: TemplateDefinition } | null {
  for (const file of files) {
    const template = file.templates.find((item) => item.id === templateId);
    if (template) {
      return { file, template };
    }
  }
  return null;
}

function buildPendingDraftTemplateId(
  item: PendingTemplateProposalQueueItem,
  category: CategoryName
): string {
  const targetTemplateId = String(item.proposal.targetTemplateId || "").trim();
  if (targetTemplateId) {
    return targetTemplateId;
  }

  const slug = slugifyName(item.proposal.title || item.proposal.description || item.queueId);
  if (!slug) {
    return buildTemplateId(category, item.queueId);
  }
  return validateTemplateId(
    `${CATEGORY_PREFIXES[category]}.${slug}`,
    "pending template suggestion id"
  );
}

function normalizeProposalText(value: unknown): string {
  return String(value || "").trim();
}

function normalizeProposalReportTexts(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => normalizeProposalText(item)).filter(Boolean);
}

function haveSameReportTexts(left: unknown, right: unknown): boolean {
  const normalizedLeft = normalizeProposalReportTexts(left);
  const normalizedRight = normalizeProposalReportTexts(right);
  if (normalizedLeft.length !== normalizedRight.length) {
    return false;
  }

  return normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

function findTemplateInCategories(
  categories: Array<{ category: CategoryName; templates: TemplateDefinition[] }>,
  templateId: string
): TemplateDefinition | null {
  for (const group of categories) {
    const found = group.templates.find((template) => template.id === templateId);
    if (found) {
      return found;
    }
  }
  return null;
}

function isPendingSuggestionPersisted(
  categories: Array<{ category: CategoryName; templates: TemplateDefinition[] }>,
  item: PendingTemplateProposalQueueItem
): boolean {
  const proposal = item.proposal;
  if (proposal.operation === "create_template") {
    const templateId = buildPendingDraftTemplateId(item, proposal.category);
    const found = findTemplateInCategories(categories, templateId);
    return !!(
      found &&
      found.enabled &&
      normalizeProposalText(found.title) === normalizeProposalText(proposal.title) &&
      normalizeProposalText(found.description) === normalizeProposalText(proposal.description) &&
      haveSameReportTexts(found.reportTexts, proposal.reportTexts)
    );
  }

  const targetTemplateId = normalizeProposalText(proposal.targetTemplateId);
  if (!targetTemplateId) {
    return false;
  }
  const found = findTemplateInCategories(categories, targetTemplateId);
  if (!found) {
    return false;
  }

  if (proposal.operation === "disable_template") {
    return found.enabled === false;
  }

  return (
    normalizeProposalText(found.title) === normalizeProposalText(proposal.title) &&
    normalizeProposalText(found.description) === normalizeProposalText(proposal.description) &&
    haveSameReportTexts(found.reportTexts, proposal.reportTexts)
  );
}

export function findPersistedPendingSuggestionQueueIds(
  categories: Array<{ category: CategoryName; templates: TemplateDefinition[] }>,
  pendingSuggestions: PendingTemplateProposalQueueItem[]
): string[] {
  return pendingSuggestions
    .filter((item) => isPendingSuggestionPersisted(categories, item))
    .map((item) => item.queueId);
}

function applyPendingSuggestionToDraftFiles(
  files: TemplateFileWithMeta[],
  item: PendingTemplateProposalQueueItem
): void {
  const proposal = item.proposal;
  const category = proposal.category;
  const reportTexts = Array.isArray(proposal.reportTexts)
    ? proposal.reportTexts.map((text) => String(text || "").trim()).filter(Boolean)
    : [];

  if (proposal.operation === "create_template") {
    const file = findFileByCategory(files, category);
    const templateId = buildPendingDraftTemplateId(item, category);
    const existing = file.templates.find((template) => template.id === templateId);

    if (existing) {
      existing.title = proposal.title || existing.title;
      existing.description = proposal.description || existing.description;
      if (reportTexts.length) {
        existing.reportTexts = reportTexts;
      }
      existing.enabled = true;
      return;
    }

    file.templates.push({
      id: templateId,
      title: proposal.title,
      description: proposal.description,
      reportTexts,
      priority: getNextPriority(file),
      enabled: true
    });
    return;
  }

  const found = proposal.targetTemplateId ? findTemplateById(files, proposal.targetTemplateId) : null;
  if (!found) {
    return;
  }

  found.template.title = proposal.title || found.template.title;
  found.template.description = proposal.description || found.template.description;
  if (reportTexts.length) {
    found.template.reportTexts = reportTexts;
  }
  if (proposal.operation === "disable_template") {
    found.template.enabled = false;
  }
}

function applyPendingSuggestionsToDraftFiles(
  files: TemplateFileWithMeta[],
  pendingSuggestions: PendingTemplateProposalQueueItem[]
): TemplateFileWithMeta[] {
  for (const item of pendingSuggestions) {
    applyPendingSuggestionToDraftFiles(files, item);
  }
  return files;
}

function findTouchedCategories(
  currentFiles: TemplateFileWithMeta[],
  nextFiles: TemplateFileWithMeta[]
): Set<CategoryName> {
  const touchedCategories = new Set<CategoryName>();

  for (const category of CATEGORIES) {
    const currentFile = findFileByCategory(currentFiles, category);
    const nextFile = findFileByCategory(nextFiles, category);
    const currentComparable = JSON.stringify({
      category: currentFile.category,
      defaultText: currentFile.defaultText,
      templates: [...currentFile.templates].sort(sortTemplates)
    });
    const nextComparable = JSON.stringify({
      category: nextFile.category,
      defaultText: nextFile.defaultText,
      templates: [...nextFile.templates].sort(sortTemplates)
    });

    if (currentComparable !== nextComparable) {
      touchedCategories.add(category);
    }
  }

  return touchedCategories;
}

export async function listTemplatesLabData(): Promise<{
  ok: true;
  registryVersion: string;
  categories: Array<{
    category: CategoryName;
    fileVersion: number;
    defaultText: string;
    templates: TemplateDefinition[];
  }>;
  pendingSuggestions: Awaited<ReturnType<typeof listPendingTemplateProposals>>;
}> {
  const files = normalizeTemplateFiles(cloneTemplateFiles());
  const pendingSuggestions = await listPendingTemplateProposals(config.pendingTemplateProposalPath);
  const stagedFiles = applyPendingSuggestionsToDraftFiles(files, pendingSuggestions);
  return {
    ok: true,
    registryVersion: getTemplateRegistry().registryVersion,
    categories: stagedFiles
      .sort((left, right) => CATEGORIES.indexOf(left.category) - CATEGORIES.indexOf(right.category))
      .map((file) => ({
        category: file.category,
        fileVersion: file.version,
          defaultText: file.defaultText,
          templates: [...file.templates].sort(sortTemplates)
        })),
    pendingSuggestions
  };
}

export async function persistApprovedTemplateSuggestion(
  item: PendingTemplateProposalQueueItem
): Promise<{
  ok: true;
  touchedCategories: CategoryName[];
  registryVersion: string;
}> {
  return withWriteLock(async () => {
    const currentFiles = normalizeTemplateFiles(cloneTemplateFiles());
    const nextFiles = normalizeTemplateFiles(
      applyPendingSuggestionsToDraftFiles(cloneTemplateFiles(), [item])
    );
    const touchedCategories = findTouchedCategories(currentFiles, nextFiles);
    const registryVersion = touchedCategories.size
      ? writeTemplateFiles(nextFiles, touchedCategories)
      : getTemplateRegistry().registryVersion;

    return {
      ok: true,
      touchedCategories: [...touchedCategories],
      registryVersion
    };
  });
}

export async function saveTemplatesLabDraft(input: {
  categories: SaveTemplateDraftCategoryInput[];
}): Promise<{
  ok: true;
  touchedCategories: CategoryName[];
  registryVersion: string;
  clearedPendingQueueIds: string[];
  clearedPendingCount: number;
}> {
  return withWriteLock(async () => {
    if (!Array.isArray(input.categories)) {
      throw withStatusCode(new Error("categories must be an array."), 400);
    }

    let submittedCategories: SaveTemplateDraftCategoryInput[];
    try {
      submittedCategories = input.categories.map((categoryInput, index) => {
        if (!categoryInput || typeof categoryInput !== "object" || Array.isArray(categoryInput)) {
          throw new Error(`categories[${index}] must be an object.`);
        }

        const record = categoryInput as Record<string, unknown>;
        if (!Array.isArray(record.templates)) {
          throw new Error(`categories[${index}].templates must be an array.`);
        }

        return {
          category: assertNonEmptyString(record.category, `categories[${index}].category`),
          fileVersion: assertPositiveInteger(
            record.fileVersion,
            `categories[${index}].fileVersion`
          ),
          defaultText: assertNonEmptyString(
            record.defaultText,
            `categories[${index}].defaultText`
          ),
          templates: record.templates as TemplateDefinition[]
        };
      });
    } catch (error) {
      throw withStatusCode(error, 400);
    }

    const diskFiles = cloneTemplateFiles();
    const submittedByCategory = new Map<CategoryName, SaveTemplateDraftCategoryInput>();

    try {
      for (const categoryInput of submittedCategories) {
        const category = assertCategory(categoryInput.category);
        if (submittedByCategory.has(category)) {
          throw new Error(`Duplicate category in save payload: ${category}`);
        }
        submittedByCategory.set(category, categoryInput);
      }

      for (const category of CATEGORIES) {
        if (!submittedByCategory.has(category)) {
          throw new Error(`Missing category in save payload: ${category}`);
        }
      }
    } catch (error) {
      throw withStatusCode(error, 400);
    }

    const nextFiles: TemplateFileWithMeta[] = [];
    const touchedCategories = new Set<CategoryName>();

    try {
      for (const category of CATEGORIES) {
        const currentFile = findFileByCategory(diskFiles, category);
        const submitted = submittedByCategory.get(category);
        if (!submitted) {
          throw new Error(`Missing category in save payload: ${category}`);
        }

        if (submitted.fileVersion !== currentFile.version) {
          const error = new Error(
            `Template file ${category} changed on disk. Refresh Templates Lab before saving.`
          );
          (error as Error & { statusCode?: number }).statusCode = 409;
          throw error;
        }

        const validated = validateTemplateRegistryFileData(currentFile.fileName, {
          category,
          version: currentFile.version,
          defaultText: submitted.defaultText,
          templates: submitted.templates
        });

        const currentComparable = JSON.stringify({
          category: currentFile.category,
          defaultText: currentFile.defaultText,
          templates: [...currentFile.templates].sort(sortTemplates)
        });
        const nextComparable = JSON.stringify({
          category: validated.category,
          defaultText: validated.defaultText,
          templates: [...validated.templates].sort(sortTemplates)
        });

        const changed = currentComparable !== nextComparable;
        if (changed) {
          touchedCategories.add(category);
        }

        nextFiles.push({
          ...validated,
          version: changed ? currentFile.version + 1 : currentFile.version,
          fileName: currentFile.fileName,
          filePath: currentFile.filePath
        });
      }
    } catch (error) {
      throw withStatusCode(error, 400);
    }

    const pendingSuggestions = await listPendingTemplateProposals(config.pendingTemplateProposalPath);
    const clearedPendingQueueIds = findPersistedPendingSuggestionQueueIds(nextFiles, pendingSuggestions);
    const registryVersion = touchedCategories.size
      ? writeTemplateFiles(nextFiles, touchedCategories)
      : getTemplateRegistry().registryVersion;

    if (clearedPendingQueueIds.length) {
      await removePendingTemplateProposals(
        config.pendingTemplateProposalPath,
        clearedPendingQueueIds
      );
    }

    return {
      ok: true,
      touchedCategories: [...touchedCategories],
      registryVersion,
      clearedPendingQueueIds,
      clearedPendingCount: clearedPendingQueueIds.length
    };
  });
}
