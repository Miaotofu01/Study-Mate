import './bin/typescript-runtime.mjs';
import path from 'node:path';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {openWorkspace} from './workspace.mjs';

export {guard, real} from './workspace.mjs';
export const root = path.dirname(fileURLToPath(import.meta.url));
export const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
export const json = p => JSON.parse(read(p));

const {version, upstreamVersion} = json(path.join(root, 'release.json'));
if (!upstreamVersion || !version || version !== json(path.join(root, '.codex-plugin/plugin.json')).version) {
  throw Error('插件版本信息不一致，请从同一构建重新安装 StudyMate。');
}

export function resolve(custom, {initialize = false} = {}) {
  return openWorkspace(custom, {upstreamVersion, plugin: root, initialize});
}

export async function summary(c) {
  const {readLibrary} = await import('./lib/library.ts');
  const data = readLibrary({workspace: c.workspace, isolateBrokenSubjects: true});
  const {readNotesStore, notesRoot} = await import('./lib/notes/store.ts');
  const notes = readNotesStore({home: c.notes});
  if (!notes.ok) throw Error('无法读取笔记库 ' + notes.code);
  return {
    version, upstreamVersion, ...c.versions, source: c.source, isolated: c.isolated,
    workspace: c.workspace, notes: notesRoot(c.notes),
    notesSchema: notes.value.schemaVersion, notesUpgradeRequired: notes.value.requiresUpgrade,
    subjects: data.subjects.map(s => ({
      slug: s.slug, title: s.name, continue: s.continue_node, nodes: s.nodes.length,
    })),
    unreadable: data.unreadable.map(x => x.dir),
  };
}

export async function serve(c, allowLabs = false) {
  const {createReaderApp} = await import('./reader.mjs');
  const {listen} = await import('./adapter.mjs');
  const app = createReaderApp({workspace: c.workspace, notes: c.notes});
  return listen(app, {workspace: c.workspace, allowLabs});
}
