import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {listFiles} from '../bin/zip.mjs';
import {zipEntries, extractZip} from '../scripts/tests/fixtures/zip.mjs';

const here = import.meta.dirname;
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'studymate-codex-')));
const json = file => JSON.parse(fs.readFileSync(file,'utf8'));
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
for (const key of Object.keys(process.env)) {
  if (/^(?:STUDYMATE_|DSH_|LEARN_WORKSPACE$|NODE_PATH$|ANTIGRAVITY_)/i.test(key)) delete process.env[key];
}
process.env.HOME = process.env.USERPROFILE = home;
assert.equal(os.homedir(),home);
process.chdir(home);
const {build,releaseFor} = await import('./build.mjs');
const upstream = json(path.resolve(here,'../package.json')).version;
assert.equal(releaseFor('7.8.9-rc.1+dev',4).version,'7.8.9-rc.1.codex.4+dev');
assert.throws(()=>releaseFor('../other'));
assert.throws(()=>build({parent:home,label:'../escape'}));
const first = build({parent:home, label:'first'});
assert.equal(first.upstreamVersion,upstream);
assert.throws(()=>build({parent:home,label:'first'}),/已存在/);
const second = build({parent:home, label:'second'});
assert.equal(first.sha256,second.sha256);
assert.equal(digest(first.archive),first.sha256);
assert.equal(fs.readFileSync(first.archive+'.sha256','utf8').split(' ')[0],first.sha256);
const index = json(path.join(first.market,'files.json'));
assert.deepEqual(Object.fromEntries(listFiles(first.out).map(({name,file}) => [name,digest(file)])),index);
assert.deepEqual(zipEntries(first.archive).sort(),Object.keys(index).map(name=>'studymate/'+name).sort());
const extracted = path.join(home,'zip 安装');
fs.mkdirSync(extracted);
extractZip(first.archive,extracted);
const installed = fs.realpathSync.native(path.join(extracted,'studymate'));
assert.deepEqual(Object.fromEntries(listFiles(installed).map(({name,file}) => [name,digest(file)])),index);
assert.equal(json(path.join(first.out,'.codex-plugin/plugin.json')).version,first.version);
assert.deepEqual(json(path.join(first.out,'release.json')),releaseFor(upstream));
const market = json(path.join(first.market,'.agents/plugins/marketplace.json'));
assert.equal(path.resolve(first.market,market.plugins[0].source.path),first.out);
for (const entry of ['skills/studymate/SKILL.md','sidecar.mjs','sm.sh','sm.ps1','README.md','client/client-notices.txt','LICENSE']) {
  assert(Object.hasOwn(index,entry),entry);
}
for (const client of ['.dsh','.gemini','StudyMate']) assert(!fs.existsSync(path.join(home,client)));
console.log('OK independent build, release metadata, reproducible ZIP, hashes and no overwrite');
const run = (file, ...args) => execFileSync(process.execPath,['--disable-warning=ExperimentalWarning',file,...args],
  {cwd:home, windowsHide:true, timeout:150_000, stdio:'inherit'});
const cli = (...args) => execFileSync(process.execPath,[path.join(installed,'cli.mjs'),...args],
  {cwd:home, windowsHide:true, timeout:30_000, encoding:'utf8'});
assert.match(cli('--help'),/doctor/);
const initial = JSON.parse(cli('init'));
assert.equal(initial.workspace,path.join(home,'StudyMate'));
assert.deepEqual(JSON.parse(cli('status')),initial);
console.log('OK ZIP entry names, extracted files and first run outside the checkout');
for (const suite of ['workspace-test.mjs','author-test.mjs','reader-test.mjs','test.mjs']) {
  run(path.join(here,suite), installed);
}
console.log('PASS StudyMate Codex');
