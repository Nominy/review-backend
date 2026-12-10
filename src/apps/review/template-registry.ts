import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CATEGORIES, createCategoryRecord } from "./rules";
import { isObject } from "../../shared/http";
import { privateDataPath } from "../../shared/private-data";
import type {
  CategoryName,
  ReviewTemplate,
  TemplatePromptCatalog,
  TemplatePromptEntry,
  TemplateDefinition,
  TemplateRegistryFile
} from "./types";

export type LoadedTemplateRegistry = {
  templatesById: Map<string, ReviewTemplate>;
  templatesByCategory: Record<CategoryName, ReviewTemplate[]>;
  defaultTextByCategory: Record<CategoryName, string>;
  promptCatalog: TemplatePromptCatalog;
  registryVersion: string;
};

export type TemplateRegistryDiskSnapshot = Array<
  TemplateRegistryFile & {
    fileName: string;
    filePath: string;
  }
>;

const TEMPLATE_DIR = fileURLToPath(new URL("../../../templates/", import.meta.url));
const templateDirectory = () => process.env.TEMPLATE_REGISTRY_DIR || TEMPLATE_DIR;
const DEFAULT_TEMPLATE_DIR = "src/apps/review/default-templates";

const GENERIC_TEMPLATES = {
  "word-accuracy.json": ["Word Accuracy", [
    ["word_accuracy.generic_change", "Слова", "Сверь изменённые слова с произнесённым."]
  ]],
  "timestamp-accuracy.json": ["Timestamp Accuracy", [
    ["timestamp_accuracy.nizkiy_precision", "Границы захватывают лишнее", "Проверь, не выходят ли границы за пределы речи."],
    ["timestamp_accuracy.nizkiy_recall", "Речь обрезана", "Проверь, что границы охватывают произнесённое целиком."]
  ]],
  "punctuation-formatting.json": ["Punctuation & Formatting", [
    ["punctuation_formatting.generic_change", "Оформление", "Проверь знаки препинания и оформление текста."]
  ]],
  "tags-emphasis.json": ["Tags & Emphasis", [
    ["tags_emphasis.generic_change", "Разметка", "Проверь, где нужна разметка и какую часть текста она охватывает."]
  ]],
  "segmentation.json": ["Segmentation", [
    ["segmentation.generic_change", "Разбиение", "Проверь разбиение записи на сегменты."]
  ]]
} as const;

let cachedRegistry: LoadedTemplateRegistry | null = null;

export function assertCategory(value: unknown, context: string): CategoryName {
  if (typeof value !== "string" || !CATEGORIES.includes(value as CategoryName)) {
    throw new Error(`${context} must be one of: ${CATEGORIES.join(", ")}`);
  }
  return value as CategoryName;
}

export function assertString(value: unknown, context: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${context} must be a non-empty string.`);
  }
  return value.trim();
}

function assertStringArray(value: unknown, context: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${context} must be an array.`);
  }

  const normalized = value.map((item, index) =>
    assertString(item, `${context}[${index}]`)
  );
  if (!normalized.length) {
    throw new Error(`${context} must contain at least one item.`);
  }
  return normalized;
}

function assertBoolean(value: unknown, context: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${context} must be a boolean.`);
  }
  return value;
}

function assertPriority(value: unknown, context: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${context} must be a finite number.`);
  }
  return parsed;
}

export function validateTemplateId(id: string, context: string): string {
  if (!/^[a-z0-9._-]+$/.test(id)) {
    throw new Error(
      `${context} must use only lowercase ASCII letters, digits, dots, underscores, and dashes.`
    );
  }
  return id;
}

export function validateTemplateRegistryFileData(
  fileName: string,
  parsed: unknown
): TemplateRegistryFile {
  if (!isObject(parsed)) {
    throw new Error(`Template file ${fileName} must contain an object.`);
  }

  const category = assertCategory(parsed.category, `${fileName}.category`);
  const version = Number(parsed.version);
  if (!Number.isInteger(version) || version <= 0) {
    throw new Error(`${fileName}.version must be a positive integer.`);
  }

  const defaultText = assertString(parsed.defaultText, `${fileName}.defaultText`);
  if (!Array.isArray(parsed.templates)) {
    throw new Error(`${fileName}.templates must be an array.`);
  }

  const templates = parsed.templates.map((template, index) => {
    if (!isObject(template)) {
      throw new Error(`${fileName}.templates[${index}] must be an object.`);
    }

    return {
      id: validateTemplateId(
        assertString(template.id, `${fileName}.templates[${index}].id`),
        `${fileName}.templates[${index}].id`
      ),
      title: assertString(template.title, `${fileName}.templates[${index}].title`),
      description: assertString(
        template.description,
        `${fileName}.templates[${index}].description`
      ),
      reportTexts: assertStringArray(
        template.reportTexts,
        `${fileName}.templates[${index}].reportTexts`
      ),
      priority: assertPriority(template.priority, `${fileName}.templates[${index}].priority`),
      enabled: assertBoolean(template.enabled, `${fileName}.templates[${index}].enabled`)
    };
  });

  return {
    category,
    version,
    defaultText,
    templates
  };
}

function parseRegistryFile(fileName: string, raw: string): TemplateRegistryFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Could not parse template file ${fileName}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  return validateTemplateRegistryFileData(fileName, parsed);
}

function toPromptEntry(template: ReviewTemplate): TemplatePromptEntry {
  return {
    id: template.id,
    description: template.description
  };
}

/** Highest priority first, then by id. */
export function sortTemplates(left: TemplateDefinition, right: TemplateDefinition): number {
  if (left.priority !== right.priority) {
    return right.priority - left.priority;
  }
  return left.id.localeCompare(right.id);
}

function ensureTemplateDirectory(): void {
  const directory = templateDirectory();
  // An existing directory without template files (a fresh volume mount, or a seed copy interrupted after mkdir) is seeded too.
  if (existsSync(directory) && readdirSync(directory).some((name) => name.endsWith(".json"))) {
    return;
  }
  const privateDirectory = privateDataPath(DEFAULT_TEMPLATE_DIR);
  const privateFiles = existsSync(privateDirectory)
    ? readdirSync(privateDirectory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
    : [];
  const seed = privateFiles.length
    ? privateFiles.map(({ name }) => [name, readFileSync(join(privateDirectory, name), "utf8")] as const)
    : Object.entries(GENERIC_TEMPLATES).map(([name, [category, templates]]) => [name, JSON.stringify({
      category,
      version: 1,
      defaultText: "Существенных замечаний нет.",
      templates: templates.map(([id, title, description]) => ({ id, title, description, reportTexts: [description], priority: 1, enabled: true }))
    }, null, 2) + "\n"] as const);
  buildTemplateRegistry(seed.map(([name, raw]) => parseRegistryFile(name, raw)));
  mkdirSync(directory, { recursive: true });
  for (const [name, raw] of seed) writeFileSync(join(directory, name), raw, { flag: "wx" });
}

export function readTemplateRegistryFiles(): TemplateRegistryDiskSnapshot {
  ensureTemplateDirectory();
  const templateFiles = readdirSync(templateDirectory(), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const files: TemplateRegistryDiskSnapshot = [];

  for (const fileName of templateFiles) {
    const raw = readFileSync(join(templateDirectory(), fileName), "utf8");
    const parsed = parseRegistryFile(fileName, raw);
    files.push({
      ...parsed,
      fileName,
      filePath: join(templateDirectory(), fileName)
    });
  }

  return files;
}

function loadTemplateRegistry(): LoadedTemplateRegistry {
  return buildTemplateRegistry(readTemplateRegistryFiles());
}

export function buildTemplateRegistry(templateFiles: TemplateRegistryFile[]): LoadedTemplateRegistry {
  const templatesById = new Map<string, ReviewTemplate>();
  const templatesByCategory = createCategoryRecord<ReviewTemplate[]>(() => []);
  const defaultTextByCategory = createCategoryRecord<string>(() => "");
  const seenCategories = new Set<CategoryName>();
  const versionParts: string[] = [];

  for (const parsed of templateFiles) {
    if (seenCategories.has(parsed.category)) {
      throw new Error(`Duplicate template file category: ${parsed.category}`);
    }
    seenCategories.add(parsed.category);
    defaultTextByCategory[parsed.category] = parsed.defaultText;
    versionParts.push(`${parsed.category}:${parsed.version}`);

    for (const template of parsed.templates) {
      if (templatesById.has(template.id)) {
        throw new Error(`Duplicate template id: ${template.id}`);
      }

      const fullTemplate: ReviewTemplate = {
        ...template,
        category: parsed.category
      };

      if (!fullTemplate.enabled) {
        continue;
      }

      templatesById.set(template.id, fullTemplate);
      templatesByCategory[parsed.category].push(fullTemplate);
    }
  }

  for (const category of CATEGORIES) {
    if (!seenCategories.has(category)) {
      throw new Error(`Missing template file for category: ${category}`);
    }
    if (!defaultTextByCategory[category]) {
      throw new Error(`Missing defaultText for category: ${category}`);
    }
    templatesByCategory[category].sort(sortTemplates);
  }

  return {
    templatesById,
    templatesByCategory,
    defaultTextByCategory,
    promptCatalog: createCategoryRecord<TemplatePromptEntry[]>((category) => templatesByCategory[category].map(toPromptEntry)),
    registryVersion: versionParts.sort((a, b) => a.localeCompare(b)).join("|")
  };
}

export function resetTemplateRegistryCache(): void {
  cachedRegistry = null;
}

export function getTemplateRegistry(): LoadedTemplateRegistry {
  if (!cachedRegistry) {
    cachedRegistry = loadTemplateRegistry();
  }
  return cachedRegistry;
}
