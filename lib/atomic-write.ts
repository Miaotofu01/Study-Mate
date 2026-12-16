/* ─────────────────────────────────────────────────────────────────────────
   StudyMate · 共享的原子文件发布：临时文件 → fsync → rename

   供 attempts / annotations / reference 三处数据落盘复用（CR-T1-001）。口径与
   `lib/notes/store.ts` 既有原子写一致：先在目标**同目录**写临时文件、刷盘、再用
   `renameSync` 原子发布；发布前任何一步失败都在 rename 之前抛错，旧文件字节原样保留。

   版本栅栏不属于这里：`expectedVersion` 校验、幂等台账都在各调用模块自己的写入口里完成，
   本模块只负责「把一份内容原子地落到目标路径」，不碰版本语义与拒绝码。
   ───────────────────────────────────────────────────────────────────────── */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 临时文件名：点开头（`reference/` 清单枚举按隐藏名跳过）、`.tmp` 收尾（不被 `.json` /
 * `.md` 枚举当成业务文件）；带进程号与随机段，并发写入不撞名。
 */
function tempPath(target: string): string {
  const dir = path.dirname(target);
  const stem = path.basename(target);
  const rand = crypto.randomBytes(8).toString('hex');
  return path.join(dir, `.${stem}.${process.pid}.${rand}.tmp`);
}

/**
 * POSIX 发布后同步目录项。Windows 不支持目录句柄 fsync 时明确降级，只承诺进程崩溃原子性，
 * 不冒充掉电持久性；其他 IO 错误仍报保存失败。口径与 `lib/notes/store.ts` 一致。
 */
let warnedDirectorySync = false;
function syncDirectory(dir: string): void {
  let handle: number | undefined;
  try {
    handle = fs.openSync(dir, 'r');
    fs.fsyncSync(handle);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EBADF'].includes(code ?? '')) {
      if (!warnedDirectorySync) {
        warnedDirectorySync = true;
        console.warn('StudyMate：当前 Windows 文件系统不支持目录 fsync；保存仅保证进程崩溃原子性，不保证掉电后的目录项持久性。');
      }
      return;
    }
    throw error;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

/** 异常路径下尽量清掉临时文件；清理失败不影响主错误。 */
function cleanupTemp(temp: string): void {
  try {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  } catch {
    // 清理失败不影响主错误。
  }
}

/**
 * 原子发布一份内容到 `target`：同目录临时文件 → 写完 fsync → 父目录 fsync（平台不支持时
 * 降级告警）→ `renameSync` 覆盖发布。
 *
 * - 发布前目标上的旧文件不受影响：任何一步失败都在 rename 之前抛错，旧字节原样保留；
 * - 临时文件在异常路径也尽量清掉，不留 `.tmp` 垃圾；
 * - Windows 上 rename 覆盖已存在文件在目标未被占用时可行；目标被其它进程独占占用时 rename
 *   会失败，原文件保持完好，错误原样抛出，由调用方映射成 `write-failed`。
 */
export function atomicPublishSync(target: string, content: string | Buffer): void {
  const dir = path.dirname(target);
  const temp = tempPath(target);
  let handle: number | undefined;
  try {
    handle = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(handle, content);
    fs.fsyncSync(handle);
  } catch (error) {
    cleanupTemp(temp);
    throw error;
  } finally {
    if (handle !== undefined) {
      try { fs.closeSync(handle); } catch {
        // 关闭失败不影响主错误。
      }
    }
  }
  try {
    fs.renameSync(temp, target);
    syncDirectory(dir);
  } catch (error) {
    cleanupTemp(temp);
    throw error;
  }
}
