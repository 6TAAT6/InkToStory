#!/usr/bin/env node
/**
 * 旧版前端静态资源归档脚本：
 * - 将带内容哈希的 web/dist/assets/* 文件复制到归档目录，避免未刷新的老页面按需加载时 404 白屏；
 * - 自动按时间（默认 30 天）与容量上限（默认 300MB）清理过旧文件，防止磁盘无限膨胀。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BYTES = 300 * 1024 * 1024;

function walkFiles(rootDir, currentDir = rootDir, result = []) {
  if (!fs.existsSync(currentDir)) return result;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rootDir, fullPath, result);
    } else if (entry.isFile() && !entry.name.toLowerCase().endsWith('.map')) {
      result.push({
        fullPath,
        relPath: path.relative(rootDir, fullPath),
      });
    }
  }
  return result;
}

const STALE_TMP_AGE_MS = 10 * 60 * 1000;

function cleanupStaleTempFiles(currentDir, nowMs) {
  if (!fs.existsSync(currentDir)) return;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith('.')) {
        cleanupStaleTempFiles(fullPath, nowMs);
      }
    } else if (entry.isFile() && entry.name.startsWith('.tmp-')) {
      try {
        const stat = fs.statSync(fullPath);
        if (nowMs - stat.mtimeMs > STALE_TMP_AGE_MS) {
          fs.rmSync(fullPath, { force: true });
        }
      } catch {
        // 忽略并发清理异常
      }
    }
  }
}

export function archiveWebAssets(options) {
  const sourceAssetsDir = path.resolve(options.sourceAssetsDir);
  const archiveDir = path.resolve(options.archiveDir);
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const nowMs = options.nowMs ?? Date.now();

  fs.mkdirSync(archiveDir, { recursive: true });

  const protectedRelPaths = new Set();
  let copied = 0;

  if (fs.existsSync(sourceAssetsDir)) {
    const srcFiles = walkFiles(sourceAssetsDir);
    const nowDate = new Date(nowMs);
    for (const file of srcFiles) {
      protectedRelPaths.add(file.relPath);
      const destPath = path.join(archiveDir, file.relPath);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (!fs.existsSync(destPath)) {
        const tmpPath = path.join(
          path.dirname(destPath),
          `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        );
        try {
          fs.copyFileSync(file.fullPath, tmpPath);
          fs.renameSync(tmpPath, destPath);
        } catch (err) {
          try {
            fs.rmSync(tmpPath, { force: true });
          } catch {
            // 忽略残留清理异常
          }
          throw err;
        }
        copied += 1;
      }
      // 刷新 mtime 标记为当前活跃构建资产，防止被过期清理误删
      try {
        fs.utimesSync(destPath, nowDate, nowDate);
      } catch {
        // 忽略时间修改受限
      }
    }
  }

  // 先专项清理超龄异常残留的 .tmp-* 隐藏临时文件，再按正常时间/容量淘汰历史旧资产
  cleanupStaleTempFiles(archiveDir, nowMs);
  let removed = 0;
  const archivedFiles = walkFiles(archiveDir).map((f) => {
    const stat = fs.statSync(f.fullPath);
    return { ...f, size: stat.size, mtimeMs: stat.mtimeMs };
  });

  const kept = [];
  for (const file of archivedFiles) {
    if (!protectedRelPaths.has(file.relPath) && nowMs - file.mtimeMs > maxAgeMs) {
      fs.rmSync(file.fullPath, { force: true });
      removed += 1;
    } else {
      kept.push(file);
    }
  }

  let totalBytes = kept.reduce((acc, f) => acc + f.size, 0);
  if (totalBytes > maxBytes) {
    kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of kept) {
      if (totalBytes <= maxBytes) break;
      if (protectedRelPaths.has(file.relPath)) continue;
      fs.rmSync(file.fullPath, { force: true });
      totalBytes -= file.size;
      removed += 1;
    }
  }

  return { copied, removed, totalBytes };
}

const currentScriptPath = path.resolve(fileURLToPath(import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === currentScriptPath) {
  const sourceAssetsDir = process.argv[2];
  const archiveDir = process.argv[3];
  if (!sourceAssetsDir || !archiveDir) {
    console.error('用法：node scripts/archive-web-assets.mjs <源assets目录> <归档目录>');
    process.exit(1);
  }
  const summary = archiveWebAssets({ sourceAssetsDir, archiveDir });
  console.log(
    `[落笔成章] 历史静态资源归档完成：新增 ${summary.copied} 个，清理过期 ${summary.removed} 个`,
  );
}
