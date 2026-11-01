import { writeFileSync } from "node:fs";
import { CATEGORIES } from "./rules";
import {
  getTemplateRegistry,
  readTemplateRegistryFiles,
  resetTemplateRegistryCache,
  sortTemplates,
  validateTemplateId,
  validateTemplateRegistryFileData,
  type TemplateRegistryDiskSnapshot
} from "./template-registry";
import { config } from "../../config";
import { createWriteLock } from "../../shared/file-store";
import { getErrorStatus, isObject } from "../../shared/http";
import {
  listPendingTemplateProposals,
  removePendingTemplateProposals
} from "./pending-template-proposals";
import type {
  CategoryName,
  PendingTemplateProposalQueueItem,
  TemplateDefinition
} from "./types";

type TemplateFileWithMeta = TemplateRegistryDiskSnapshot[number];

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

const withWriteLock = createWriteLock();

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

/** Validates every file and the set as a whole (one file per category, template IDs unique across files). */
function normalizeTemplateFiles(files: TemplateFileWithMeta[]): TemplateFileWithMeta[] {
  const validatedFiles = files.map((file) => ({
    ...validateTemplateRegistryFileData(file.fileName, file),
    fileName: file.fileName,
    filePath: file.filePath
  }));
  // Unlike the registry, which only indexes enabled templates, IDs must be unique across disabled ones too.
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

/** Reads fresh, validated copies of the template files; callers may mutate them freely. */
function readTemplateFiles(): TemplateFileWithMeta[] {
  return normalizeTemplateFiles(readTemplateRegistryFiles());
}

/** Writes the touched (already validated) category files and returns the resulting registry version. */
function writeTemplateFiles(files: TemplateFileWithMeta[], touchedCategories: Set<CategoryName>): string {
  if (!touchedCategories.size) {
    return getTemplateRegistry().registryVersion;
  }
  for (const file of files) {
    if (!touchedCategories.has(file.category)) {
      continue;
    }
    writeFileSync(
      file.filePath,
      `${JSON.stringify(
        {
          category: file.category,
          version: file.version,
          defaultText: file.defaultText,
          templates: [...file.templates].sort(sortTemplates)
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
  return `u${char.codePointAt(0)!.toString(16)}`;
}

function slugifyName(name: string): string {
  return Array.from(name.trim().toLowerCase(), transliterateChar)
    .join("")
    .replace(/[^a-z0-9]+/g, "_")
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

function findTemplateById(
  groups: Array<{ templates: TemplateDefinition[] }>,
  templateId: string
): TemplateDefinition | null {
  for (const group of groups) {
    const template = group.templates.find((item) => item.id === templateId);
    if (template) {
      return template;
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

/** Whether the template already carries the proposal's title, description and report texts. */
function hasProposalContent(template: TemplateDefinition, proposal: PendingTemplateProposalQueueItem["proposal"]): boolean {
  return (
    normalizeProposalText(template.title) === normalizeProposalText(proposal.title) &&
    normalizeProposalText(template.description) === normalizeProposalText(proposal.description) &&
    JSON.stringify(normalizeProposalReportTexts(template.reportTexts)) ===
      JSON.stringify(normalizeProposalReportTexts(proposal.reportTexts))
  );
}

function isPendingSuggestionPersisted(
  categories: Array<{ category: CategoryName; templates: TemplateDefinition[] }>,
  item: PendingTemplateProposalQueueItem
): boolean {
  const proposal = item.proposal;
  if (proposal.operation === "create_template") {
    const found = findTemplateById(categories, buildPendingDraftTemplateId(item, proposal.category));
    return !!found && found.enabled && hasProposalContent(found, proposal);
  }

  const targetTemplateId = normalizeProposalText(proposal.targetTemplateId);
  const found = targetTemplateId ? findTemplateById(categories, targetTemplateId) : null;
  if (!found) {
    return false;
  }
  return proposal.operation === "disable_template" ? found.enabled === false : hasProposalContent(found, proposal);
}

export function findPersistedPendingSuggestionQueueIds(
  categories: Array<{ category: CategoryName; templates: TemplateDefinition[] }>,
  pendingSuggestions: PendingTemplateProposalQueueItem[]
): string[] {
  return pendingSuggestions
    .filter((item) => isPendingSuggestionPersisted(categories, item))
    .map((item) => item.queueId);
}

function applyPendingSuggestionsToDraftFiles(
  files: TemplateFileWithMeta[],
  pendingSuggestions: PendingTemplateProposalQueueItem[]
): TemplateFileWithMeta[] {
  for (const item of pendingSuggestions) {
    const proposal = item.proposal;
    const reportTexts = normalizeProposalReportTexts(proposal.reportTexts);
    let template: TemplateDefinition | null;

    if (proposal.operation === "create_template") {
      const file = findFileByCategory(files, proposal.category);
      const templateId = buildPendingDraftTemplateId(item, proposal.category);
      template = file.templates.find((candidate) => candidate.id === templateId) || null;
      if (!template) {
        file.templates.push({
          id: templateId,
          title: proposal.title,
          description: proposal.description,
          reportTexts,
          // New suggestions rank ahead of every existing template in their category.
          priority: file.templates.length ? Math.min(...file.templates.map((candidate) => candidate.priority)) - 1 : 100,
          enabled: true
        });
        continue;
      }
      template.enabled = true;
    } else {
      template = proposal.targetTemplateId ? findTemplateById(files, proposal.targetTemplateId) : null;
      if (!template) {
        continue;
      }
      if (proposal.operation === "disable_template") {
        template.enabled = false;
      }
    }

    template.title = proposal.title || template.title;
    template.description = proposal.description || template.description;
    if (reportTexts.length) {
      template.reportTexts = reportTexts;
    }
  }
  return files;
}

function comparableContent(file: Pick<TemplateFileWithMeta, "category" | "defaultText" | "templates">): string {
  return JSON.stringify({
    category: file.category,
    defaultText: file.defaultText,
    templates: [...file.templates].sort(sortTemplates)
  });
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
  const pendingSuggestions = await listPendingTemplateProposals(config.pendingTemplateProposalPath);
  const stagedFiles = applyPendingSuggestionsToDraftFiles(readTemplateFiles(), pendingSuggestions);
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
    const currentFiles = readTemplateFiles();
    const nextFiles = normalizeTemplateFiles(applyPendingSuggestionsToDraftFiles(readTemplateFiles(), [item]));
    const touchedCategories = new Set<CategoryName>();
    for (const file of nextFiles) {
      if (comparableContent(file) !== comparableContent(findFileByCategory(currentFiles, file.category))) {
        touchedCategories.add(file.category);
        // Lab drafts loaded before this approval must fail their optimistic version check.
        file.version += 1;
      }
    }

    return {
      ok: true,
      touchedCategories: [...touchedCategories],
      registryVersion: writeTemplateFiles(nextFiles, touchedCategories)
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
    const diskFiles = readTemplateRegistryFiles();
    const nextFiles: TemplateFileWithMeta[] = [];
    const touchedCategories = new Set<CategoryName>();

    // Every payload problem is a 400; the stale-version conflict keeps its own 409.
    try {
      if (!Array.isArray(input.categories)) {
        throw new Error("categories must be an array.");
      }
      const submittedCategories = input.categories.map((categoryInput, index): SaveTemplateDraftCategoryInput => {
        if (!isObject(categoryInput)) {
          throw new Error(`categories[${index}] must be an object.`);
        }
        if (!Array.isArray(categoryInput.templates)) {
          throw new Error(`categories[${index}].templates must be an array.`);
        }
        return {
          category: assertNonEmptyString(categoryInput.category, `categories[${index}].category`),
          fileVersion: assertPositiveInteger(categoryInput.fileVersion, `categories[${index}].fileVersion`),
          defaultText: assertNonEmptyString(categoryInput.defaultText, `categories[${index}].defaultText`),
          templates: categoryInput.templates as TemplateDefinition[]
        };
      });

      const submittedByCategory = new Map<CategoryName, SaveTemplateDraftCategoryInput>();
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

      for (const category of CATEGORIES) {
        const currentFile = findFileByCategory(diskFiles, category);
        const submitted = submittedByCategory.get(category)!;

        if (submitted.fileVersion !== currentFile.version) {
          throw Object.assign(
            new Error(`Template file ${category} changed on disk. Refresh Templates Lab before saving.`),
            { statusCode: 409 }
          );
        }

        const validated = validateTemplateRegistryFileData(currentFile.fileName, {
          category,
          version: currentFile.version,
          defaultText: submitted.defaultText,
          templates: submitted.templates
        });

        const changed = comparableContent(currentFile) !== comparableContent(validated);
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
      // Template ids must also be unique across categories; a clash is a draft error, not a server failure.
      normalizeTemplateFiles(nextFiles);
    } catch (error) {
      throw Object.assign(error as Error, { statusCode: getErrorStatus(error, 400) });
    }

    const pendingSuggestions = await listPendingTemplateProposals(config.pendingTemplateProposalPath);
    const clearedPendingQueueIds = findPersistedPendingSuggestionQueueIds(nextFiles, pendingSuggestions);
    const registryVersion = writeTemplateFiles(nextFiles, touchedCategories);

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
