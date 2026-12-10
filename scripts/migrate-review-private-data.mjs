import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const source = process.argv[2];
if (!source || process.argv.length > 3) throw new Error('Usage: node scripts/migrate-review-private-data.mjs <pre-release-checkout-or-copy>');
const root = fileURLToPath(new URL('../', import.meta.url));
const destination = resolve(root, process.env.REVIEW_PRIVATE_DATA_DIR?.trim() || '.review-private');
const files = [
  'docs/reference',
  'docs/prompts/master_prompt_ru.md',
  'src/shared/guidelines/source.json',
  'src/apps/drafting/data/examples/ru-gold-2sp-v1.examples.json',
  'src/apps/drafting/data/rule-packs/ru-gold-2sp-v1.json',
  'src/apps/review/default-templates',
  'src/apps/review/smoke-eval-cases.json',
  'scripts/import-review-guidelines.mjs',
  'scripts/punctuation-bench-emotion.json'
];
const sourceFile = (name) => ts.createSourceFile(name, readFileSync(resolve(source, name), 'utf8'), ts.ScriptTarget.Latest, true);

function declared(file, name) {
  const value = file.statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations])
    .find(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === name)?.initializer;
  if (!value) throw new Error(`Missing ${name} in ${file.fileName}; supply the original sources from before the public cleanup.`);
  return value;
}

function staticText(element, constants = {}) {
  if (ts.isStringLiteral(element)) return element.text;
  if (ts.isTemplateExpression(element)) {
    let result = element.head.text;
    for (const { expression, literal } of element.templateSpans) {
      if (!ts.isIdentifier(expression) || !Object.hasOwn(constants, expression.text)) {
        throw new Error(`Unknown interpolation in ${element.getSourceFile().fileName}`);
      }
      result += constants[expression.text] + literal.text;
    }
    return result;
  }
  throw new Error(`Expected static text in ${element.getSourceFile().fileName}`);
}

const strings = (elements, constants) => elements.map(element => staticText(element, constants));

function returned(file, name) {
  const fn = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  return fn?.body?.statements.find(ts.isReturnStatement)?.expression;
}

function joined(file, name, constants) {
  const value = declared(file, name);
  if (!ts.isCallExpression(value) || !ts.isPropertyAccessExpression(value.expression) ||
      value.expression.name.text !== 'join' || !ts.isArrayLiteralExpression(value.expression.expression)) {
    throw new Error(`Unexpected ${name} in ${file.fileName}`);
  }
  return strings(value.expression.expression.elements, constants).join('\n');
}

const draft = sourceFile('src/apps/drafting/prompt.ts');
const builder = draft.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'buildUserPrompt');
const draftStatements = builder?.body?.statements ?? [];
const audio = draftStatements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations])
  .find(declaration => declaration.name.getText(draft) === 'audioCueLines')?.initializer;
const text = returned(draft, 'buildUserPrompt');
if (!audio || !ts.isConditionalExpression(audio) || !ts.isArrayLiteralExpression(audio.whenTrue) ||
    !text || !ts.isCallExpression(text) || !ts.isPropertyAccessExpression(text.expression) || !ts.isArrayLiteralExpression(text.expression.expression)) {
  throw new Error('Unexpected drafting prompt; supply the original sources from before the public cleanup.');
}
const audioEnd = audio.whenTrue.elements.findIndex(element => ts.isStringLiteral(element) && element.text === 'Audio clips:');
const textEnd = text.expression.expression.elements.findIndex(element => ts.isSpreadElement(element) && element.expression.getText(draft) === 'audioCueLines');
if (audioEnd !== 26 || textEnd !== 16) throw new Error('Unexpected drafting prompt layout; migrate this version manually.');
const lookup = sourceFile('src/apps/helper/lookup-model.ts');
const grading = returned(sourceFile('src/apps/grading/policy.ts'), 'gradingPolicy');
if (!grading || !ts.isObjectLiteralExpression(grading)) throw new Error('Unexpected grading policy');
const gradingText = name => {
  const property = grading.properties.find(node => ts.isPropertyAssignment(node) && node.name.getText() === name);
  if (!property) throw new Error(`Missing grading policy property: ${name}`);
  return staticText(property.initializer);
};
const prompts = {
  reviewInterpretation: joined(sourceFile('src/shared/guidelines.ts'), 'REVIEW_INTERPRETATION'),
  draftingAudioRules: strings(audio.whenTrue.elements.slice(6, audioEnd)),
  draftingTextRules: strings(text.expression.expression.elements.slice(8, textEnd)),
  punctuation: joined(sourceFile('src/apps/drafting/punctuation.ts'), 'PUNCTUATION_SYSTEM_PROMPT'),
  lookup: joined(lookup, 'LOOKUP_SYSTEM_PROMPT', { LOOKUP_RULES_HEADING: staticText(declared(lookup, 'LOOKUP_RULES_HEADING')) }),
  grading: { ownership: gradingText('ownership'), evidence: gradingText('evidence') }
};

const refreshScript = sourceFile('scripts/refresh-review-templates.mjs');
const corrections = declared(refreshScript, 'corrections');
if (!ts.isObjectLiteralExpression(corrections)) throw new Error('Unexpected template correction data');
const correctionData = Object.fromEntries(corrections.properties.map(property => {
  if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name) || !ts.isArrayLiteralExpression(property.initializer)) {
    throw new Error('Unexpected template correction');
  }
  return [property.name.text, strings(property.initializer.elements)];
}));

const generated = { 'prompt-overrides.json': prompts, 'template-corrections.json': correctionData };
for (const name of files) {
  if (!existsSync(resolve(source, name))) throw new Error(`Missing original input: ${name}`);
}
for (const name of [...files, ...Object.keys(generated)]) {
  if (existsSync(resolve(destination, name))) throw new Error(`Refusing to overwrite existing private data: ${name}`);
}
for (const name of files) {
  const target = resolve(destination, name);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(resolve(source, name), target, { recursive: true, errorOnExist: true, force: false });
}
for (const [name, data] of Object.entries(generated)) {
  writeFileSync(resolve(destination, name), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
}
console.log(`Copied private data to ${destination}.`);
