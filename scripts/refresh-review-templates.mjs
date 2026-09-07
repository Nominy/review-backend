import { readFileSync, writeFileSync, readdirSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDefaultEnvFiles } from '../src/shared/env.ts';
import { privateDataPath, readPrivateText } from '../src/shared/private-data.ts';
const root = fileURLToPath(new URL('../', import.meta.url));
loadDefaultEnvFiles();
const raw = readPrivateText('template-corrections.json');
if (raw === undefined) {
  console.log('Skipping template refresh: local template corrections are not installed.');
  process.exit(0);
}
const corrections = JSON.parse(raw);
const directories = process.argv.slice(2).length
  ? process.argv.slice(2).map(path => resolve(path))
  : [privateDataPath('src/apps/review/default-templates')];
const backup = resolve(root, 'data/guideline-migration-backups', new Date().toISOString().replace(/[:.]/g, '-'));
for (const directory of directories) {
  if (!existsSync(directory)) continue;
  for (const file of readdirSync(directory).filter(name => name.endsWith('.json'))) {
    const path = resolve(directory, file), original = readFileSync(path, 'utf8'), group = JSON.parse(original); let changed = false;
    if (!Array.isArray(group.templates)) continue;
    for (const template of group.templates) {
      const correction = corrections[template.id]; if (!correction) continue;
      if (template.description === correction[0] && JSON.stringify(template.reportTexts) === JSON.stringify([correction[1]])) continue;
      template.description = correction[0]; template.reportTexts = [correction[1]]; changed = true;
    }
    if (!changed) continue;
    const backupDirectory = resolve(backup, directory.replace(/[:\\/]/g, '_')); mkdirSync(backupDirectory, { recursive: true }); copyFileSync(path, resolve(backupDirectory, file));
    group.version += 1; writeFileSync(path, JSON.stringify(group, null, 2) + '\n');
    console.log('Updated ' + path);
  }
}
