import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The lab contract runs "sh check.sh". Restrict PATH changes to this process
// and do not look for binaries in the current course directory.
export function prepareLabShell() {
  const windows = process.platform === 'win32';
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(p => path.isAbsolute(p));
  const candidates = [];
  if (windows) {
    const git = process.env.SM_GIT;
    if (git && path.isAbsolute(git)) candidates.push(path.resolve(path.dirname(git), '../bin/sh.exe'));
    for (const dir of dirs) {
      if (fs.existsSync(path.join(dir, 'git.exe'))) candidates.push(path.resolve(dir, '../bin/sh.exe'));
    }
    candidates.push(...dirs.map(dir => path.join(dir, 'sh.exe')));
  } else {
    candidates.push(...dirs.map(dir => path.join(dir, 'sh')), '/bin/sh', '/usr/bin/sh');
  }
  for (const file of candidates) {
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
    } catch { continue; }
    const bin = path.dirname(file);
    // Preserve the selected Python/compiler toolchain ahead of system binaries.
    if (windows) {
      process.env.PATH = [bin, ...dirs.filter(dir => dir !== bin)].join(path.delimiter);
      // A non-login Git Bash may not have a mounted /tmp. The upstream
      // clean-run and solution-run scripts both call mktemp -d.
      if (!process.env.TMPDIR) process.env.TMPDIR = os.tmpdir().replaceAll('\\','/');
    }
    else process.env.PATH = [...new Set([...dirs, bin])].join(path.delimiter);
    return file;
  }
  throw Error(windows
    ? '运行实验需要 Git for Windows 的 sh.exe。请检查 PATH 或将 SM_GIT 设为 git.exe 的绝对路径。'
    : '运行实验需要 POSIX sh。请在本机检查 /bin/sh 或 PATH。');
}
