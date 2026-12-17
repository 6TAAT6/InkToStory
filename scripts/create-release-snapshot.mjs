#!/usr/bin/env node
/**
 * 独立不可变发布快照构建器：
 * - 校验 buildId 为合法单一路径段且目标目录不存在，严禁复用覆写正在运行的同名快照；
 * - 复制 shared / server / web 构建产物，并将 node_modules 以硬链接（跨盘自动回退复制）冻结到快照内，
 *   保证后续仓库执行 pnpm install / pnpm build 时绝不影响运行中的老槽位进程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SAFE_BUILD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validateBuildId(buildId) {
  if (
    typeof buildId !== 'string' ||
    !SAFE_BUILD_ID_RE.test(buildId) ||
    buildId.includes('..') ||
    buildId.includes('/') ||
    buildId.includes('\\')
  ) {
    throw new Error(`非法构建号 "${String(buildId)}"：仅允许字母、数字、点、下划线与连字符组成的单一目录名`);
  }
}

function copyIsolatedFile(src, dst) {
  // 优先采用内核写时复制（CoW / reflink），不支持时自动回退独立物理拷贝，彻底杜绝与工作区共享 inode
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
}

function cloneTreeIsolated(srcDir, dstDir, options = {}) {
  const skipNames = options.skipNames ?? new Set();
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(srcPath);
      fs.symlinkSync(linkTarget, dstPath);
    } else if (entry.isDirectory()) {
      cloneTreeIsolated(srcPath, dstPath);
    } else if (entry.isFile()) {
      copyIsolatedFile(srcPath, dstPath);
    }
  }
}

export function assertWebManifestMatchesBundle(webDistDir) {
  const manifestPath = path.join(webDistDir, 'version.json');
  const indexHtmlPath = path.join(webDistDir, 'index.html');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(indexHtmlPath)) {
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const manifestBuildId = typeof manifest?.buildId === 'string' ? manifest.buildId.trim() : '';
  if (!manifestBuildId || manifestBuildId === 'dev') {
    return;
  }
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  const scriptMatches = Array.from(
    indexHtml.matchAll(/<script\b[^>]*\bsrc="\/?(assets\/[^"]+\.js)"[^>]*>/gi),
  );
  if (scriptMatches.length === 0) {
    return;
  }
  const matchedInBundle = scriptMatches.some((m) => {
    const relPath = m[1];
    const absPath = path.join(webDistDir, relPath);
    if (!fs.existsSync(absPath)) return false;
    return fs.readFileSync(absPath, 'utf8').includes(manifestBuildId);
  });
  if (!matchedInBundle) {
    const scripts = scriptMatches.map((m) => m[1]).join(', ');
    throw new Error(
      `web/dist/version.json 中的 buildId（${manifestBuildId}）与前端构建产物（${scripts}）内嵌构建号不一致；严禁直接手工修改 version.json，请先重新执行 pnpm build 后再发布，否则浏览器会出现「立即更新」无限弹窗`,
    );
  }
}

export function createReleaseSnapshot(options) {
  const rootDir = path.resolve(options.rootDir);
  const releasesRoot = path.resolve(options.releasesRoot);
  const buildId = options.buildId;
  validateBuildId(buildId);
  assertWebManifestMatchesBundle(path.join(rootDir, 'web/dist'));

  fs.mkdirSync(releasesRoot, { recursive: true });
  const releaseDir = path.join(releasesRoot, buildId);
  if (fs.existsSync(releaseDir)) {
    throw new Error(
      `发布快照目录已存在（${releaseDir}），禁止覆盖可能正在运行的同构建号版本；请移除重复的 LUOBI_BUILD_ID 或使用新构建号后重试`,
    );
  }

  // 先在同级临时目录组装完毕再原子重命名，避免半成品快照暴露
  const tmpDir = fs.mkdtempSync(path.join(releasesRoot, `.tmp-${buildId}-`));
  try {
    fs.mkdirSync(path.join(tmpDir, 'server'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'shared'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'web'), { recursive: true });

    fs.copyFileSync(path.join(rootDir, 'package.json'), path.join(tmpDir, 'package.json'));
    fs.copyFileSync(
      path.join(rootDir, 'shared/package.json'),
      path.join(tmpDir, 'shared/package.json'),
    );
    fs.cpSync(path.join(rootDir, 'shared/dist'), path.join(tmpDir, 'shared/dist'), {
      recursive: true,
    });
    fs.copyFileSync(
      path.join(rootDir, 'server/package.json'),
      path.join(tmpDir, 'server/package.json'),
    );
    fs.cpSync(path.join(rootDir, 'server/dist'), path.join(tmpDir, 'server/dist'), {
      recursive: true,
    });
    fs.cpSync(path.join(rootDir, 'web/dist'), path.join(tmpDir, 'web/dist'), {
      recursive: true,
    });

    // 冻结 pnpm 存储与工作区依赖视图至当前快照（CoW / 独立物理副本，绝不与工作区共享 inode）
    const rootPnpmDir = path.join(rootDir, 'node_modules/.pnpm');
    if (fs.existsSync(rootPnpmDir)) {
      cloneTreeIsolated(rootPnpmDir, path.join(tmpDir, 'node_modules/.pnpm'));
    }
    const sharedNm = path.join(rootDir, 'shared/node_modules');
    if (fs.existsSync(sharedNm)) {
      cloneTreeIsolated(sharedNm, path.join(tmpDir, 'shared/node_modules'));
    }
    const serverNm = path.join(rootDir, 'server/node_modules');
    if (fs.existsSync(serverNm)) {
      cloneTreeIsolated(serverNm, path.join(tmpDir, 'server/node_modules'), {
        skipNames: new Set(['@luobi']),
      });
    }
    fs.mkdirSync(path.join(tmpDir, 'server/node_modules/@luobi'), { recursive: true });
    fs.symlinkSync('../../../shared', path.join(tmpDir, 'server/node_modules/@luobi/shared'));

    fs.renameSync(tmpDir, releaseDir);
    return releaseDir;
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

const currentScriptPath = path.resolve(fileURLToPath(import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === currentScriptPath) {
  const [rootDir, releasesRoot, buildId] = process.argv.slice(2);
  if (!rootDir || !releasesRoot || !buildId) {
    console.error('用法：node scripts/create-release-snapshot.mjs <仓库根目录> <快照根目录> <构建号>');
    process.exit(1);
  }
  const outDir = createReleaseSnapshot({ rootDir, releasesRoot, buildId });
  console.log(`[落笔成章] 已创建不可变发布快照：${outDir}`);
}
