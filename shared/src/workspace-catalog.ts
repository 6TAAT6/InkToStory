/**
 * 工作台卷章目录纯状态推演：
 * - 统一收口“新增章/章纲落到哪一卷”的归属判定，避免选中某卷后仍误落回旧 activeChapter 所在卷；
 * - 统一收口“删除卷/章后编辑器跳往何处”的回位判定，避免跨栏强切或指向已删文档。
 */

export type WorkspaceCatalogTarget =
  | { kind: 'work_detail' }
  | { kind: 'work_outline' }
  | { kind: 'volume_outline'; id: string }
  | { kind: 'chapter_outline'; id: string }
  | { kind: 'chapter_content'; id: string }
  | { kind: 'character'; id: string }
  | { kind: 'world_setting'; id: string }
  | { kind: 'inspiration'; id: string }
  | { kind: 'inspiration_empty' };

export interface VolumeRef {
  id: string;
}

export interface ChapterVolumeRef {
  id: string;
  volumeId: string;
}

export interface ResolveTargetVolumeParams {
  /** 显式指定的分卷 ID（例如点击某一卷行内“在此卷新增章/章纲”按钮） */
  explicitVolumeId?: string | null;
  /** 中栏当前正在查看/编辑的目标 */
  target: WorkspaceCatalogTarget;
  /** 作品当前按顺序排列的全部分卷 */
  volumes: ReadonlyArray<VolumeRef>;
  /** 作品当前按顺序排列的全部章节 */
  chapters: ReadonlyArray<ChapterVolumeRef>;
  /** 用户最近明确选中或刚新建的分卷 ID */
  selectedVolumeId?: string | null;
  /** 最近打开章节的所属分卷 ID（仅作兜底，绝不覆盖当前已选中的卷纲） */
  activeChapterVolumeId?: string | null;
}

/**
 * 推导本次“新增章 / 新增章纲”应归属的分卷 ID。
 *
 * 优先级：
 * 1. 显式传入且仍存在的 explicitVolumeId；
 * 2. 当前正在查看某一卷的卷纲（target.kind === 'volume_outline'）时，强制落入该卷；
 * 3. 用户最近明确聚焦或刚新建且仍存在的 selectedVolumeId；
 * 4. 当前正在查看某一章的正文或章纲时，落入该章所属分卷；
 * 5. activeChapterVolumeId 兜底；
 * 6. 作品最后一卷兜底。
 */
export function resolveTargetVolumeId({
  explicitVolumeId,
  target,
  volumes,
  chapters,
  selectedVolumeId,
  activeChapterVolumeId,
}: ResolveTargetVolumeParams): string | null {
  if (volumes.length === 0) return null;
  const volumeIds = new Set(volumes.map((v) => v.id));

  if (explicitVolumeId && volumeIds.has(explicitVolumeId)) {
    return explicitVolumeId;
  }

  if (target.kind === 'volume_outline' && volumeIds.has(target.id)) {
    return target.id;
  }

  if (selectedVolumeId && volumeIds.has(selectedVolumeId)) {
    return selectedVolumeId;
  }

  if (target.kind === 'chapter_outline' || target.kind === 'chapter_content') {
    const targetChapter = chapters.find((ch) => ch.id === target.id);
    if (targetChapter && volumeIds.has(targetChapter.volumeId)) {
      return targetChapter.volumeId;
    }
  }

  if (activeChapterVolumeId && volumeIds.has(activeChapterVolumeId)) {
    return activeChapterVolumeId;
  }

  return volumes[volumes.length - 1]?.id ?? null;
}

export type PostDeleteNavigationAction =
  | { type: 'keep' }
  | { type: 'open_chapter'; chapterId: string; mode: 'content' | 'outline' }
  | { type: 'switch_target'; target: WorkspaceCatalogTarget };

export interface ResolvePostDeleteChapterParams {
  currentTarget: WorkspaceCatalogTarget;
  deletedChapterId: string;
  deletedVolumeId: string;
  /** 删除前同卷章节 ID 顺序，用于优先切到相邻章节 */
  previousVolumeChapterIds: ReadonlyArray<string>;
  remainingVolumes: ReadonlyArray<VolumeRef>;
  remainingChapters: ReadonlyArray<ChapterVolumeRef>;
}

/**
 * 删除单章后的视图回位策略：
 * - 若当前未停留在被删章节上，保持原视图不动；
 * - 若正在看被删章节，则保持原编辑模式（章纲留章纲、正文留正文），优先切向同卷相邻章节；
 * - 同卷已无章节时：章纲模式回退到该卷卷纲，正文模式切向剩余首章或作品详情。
 */
export function resolvePostDeleteChapterAction({
  currentTarget,
  deletedChapterId,
  deletedVolumeId,
  previousVolumeChapterIds,
  remainingVolumes,
  remainingChapters,
}: ResolvePostDeleteChapterParams): PostDeleteNavigationAction {
  const isViewingDeleted =
    (currentTarget.kind === 'chapter_content' || currentTarget.kind === 'chapter_outline') &&
    currentTarget.id === deletedChapterId;

  if (!isViewingDeleted) {
    return { type: 'keep' };
  }

  const mode: 'content' | 'outline' =
    currentTarget.kind === 'chapter_outline' ? 'outline' : 'content';

  const sameVolumeRemaining = remainingChapters.filter((ch) => ch.volumeId === deletedVolumeId);
  if (sameVolumeRemaining.length > 0) {
    const prevIdx = previousVolumeChapterIds.indexOf(deletedChapterId);
    const sameVolumeIds = new Set(sameVolumeRemaining.map((ch) => ch.id));
    let neighborId: string | null = null;
    if (prevIdx >= 0) {
      // 优先向后找下一章，否则向前找上一章
      for (let i = prevIdx + 1; i < previousVolumeChapterIds.length; i += 1) {
        const candidate = previousVolumeChapterIds[i];
        if (candidate && sameVolumeIds.has(candidate)) {
          neighborId = candidate;
          break;
        }
      }
      if (!neighborId) {
        for (let i = prevIdx - 1; i >= 0; i -= 1) {
          const candidate = previousVolumeChapterIds[i];
          if (candidate && sameVolumeIds.has(candidate)) {
            neighborId = candidate;
            break;
          }
        }
      }
    }
    return {
      type: 'open_chapter',
      chapterId: neighborId ?? sameVolumeRemaining[0]!.id,
      mode,
    };
  }

  if (mode === 'outline' && remainingVolumes.some((v) => v.id === deletedVolumeId)) {
    return {
      type: 'switch_target',
      target: { kind: 'volume_outline', id: deletedVolumeId },
    };
  }

  if (remainingChapters.length > 0) {
    return {
      type: 'open_chapter',
      chapterId: remainingChapters[0]!.id,
      mode,
    };
  }

  return {
    type: 'switch_target',
    target: { kind: 'work_detail' },
  };
}

export interface ResolvePostDeleteVolumeParams {
  currentTarget: WorkspaceCatalogTarget;
  deletedVolumeId: string;
  deletedChapterIds: ReadonlySet<string>;
  /** 删除前分卷 ID 顺序，用于优先切到相邻分卷 */
  previousVolumeIds: ReadonlyArray<string>;
  remainingVolumes: ReadonlyArray<VolumeRef>;
  remainingChapters: ReadonlyArray<ChapterVolumeRef>;
}

/**
 * 删除整卷后的视图回位策略：
 * - 若当前未停留在被删分卷或其卷内章节，保持原视图不动；
 * - 若正在看被删卷纲或卷内章纲，优先切向相邻分卷卷纲，无卷时回到本书总纲；
 * - 若正在看卷内正文，优先切向剩余首章正文，无章时回到作品详情。
 */
export function resolvePostDeleteVolumeAction({
  currentTarget,
  deletedVolumeId,
  deletedChapterIds,
  previousVolumeIds,
  remainingVolumes,
  remainingChapters,
}: ResolvePostDeleteVolumeParams): PostDeleteNavigationAction {
  const isViewingDeletedVolume =
    currentTarget.kind === 'volume_outline' && currentTarget.id === deletedVolumeId;
  const isViewingDeletedChapter =
    (currentTarget.kind === 'chapter_outline' || currentTarget.kind === 'chapter_content') &&
    deletedChapterIds.has(currentTarget.id);

  if (!isViewingDeletedVolume && !isViewingDeletedChapter) {
    return { type: 'keep' };
  }

  if (currentTarget.kind === 'chapter_content') {
    if (remainingChapters.length > 0) {
      return {
        type: 'open_chapter',
        chapterId: remainingChapters[0]!.id,
        mode: 'content',
      };
    }
    return {
      type: 'switch_target',
      target: { kind: 'work_detail' },
    };
  }

  if (remainingVolumes.length > 0) {
    const prevIdx = previousVolumeIds.indexOf(deletedVolumeId);
    const remainingVolumeIds = new Set(remainingVolumes.map((v) => v.id));
    let neighborVolId: string | null = null;
    if (prevIdx >= 0) {
      for (let i = prevIdx + 1; i < previousVolumeIds.length; i += 1) {
        const candidate = previousVolumeIds[i];
        if (candidate && remainingVolumeIds.has(candidate)) {
          neighborVolId = candidate;
          break;
        }
      }
      if (!neighborVolId) {
        for (let i = prevIdx - 1; i >= 0; i -= 1) {
          const candidate = previousVolumeIds[i];
          if (candidate && remainingVolumeIds.has(candidate)) {
            neighborVolId = candidate;
            break;
          }
        }
      }
    }
    return {
      type: 'switch_target',
      target: { kind: 'volume_outline', id: neighborVolId ?? remainingVolumes[0]!.id },
    };
  }

  return {
    type: 'switch_target',
    target: { kind: 'work_outline' },
  };
}

export interface ResolveBatchDeleteNavigationParams {
  currentTarget: WorkspaceCatalogTarget;
  deletedVolumeIds: ReadonlySet<string>;
  deletedChapterIds: ReadonlySet<string>;
  previousVolumes: ReadonlyArray<{ id: string }>;
  previousChapters: ReadonlyArray<{ id: string; volumeId: string }>;
  remainingVolumes: ReadonlyArray<{ id: string }>;
  remainingChapters: ReadonlyArray<{ id: string; volumeId: string }>;
}

/**
 * 批量删除或撤销新建分卷/章节后的统一安全回位策略：
 * - 始终以刷新后的 remainingVolumes / remainingChapters 核对当前视图存活状态，避免漏报已删项；
 * - 批量删多卷时按当前查看的卷 ID 或当前章节原所属卷 ID 精准回位，不写死首个被删卷 ID；
 * - 确保只要当前目标已不存在，就绝不返回 keep。
 */
export function resolveBatchDeleteNavigationAction({
  currentTarget,
  deletedVolumeIds,
  deletedChapterIds,
  previousVolumes,
  previousChapters,
  remainingVolumes,
  remainingChapters,
}: ResolveBatchDeleteNavigationParams): PostDeleteNavigationAction {
  const remainingVolumeIdSet = new Set(remainingVolumes.map((v) => v.id));
  const remainingChapterIdSet = new Set(remainingChapters.map((c) => c.id));

  if (currentTarget.kind === 'volume_outline') {
    const isGone =
      deletedVolumeIds.has(currentTarget.id) || !remainingVolumeIdSet.has(currentTarget.id);
    if (!isGone) return { type: 'keep' };
    return resolvePostDeleteVolumeAction({
      currentTarget,
      deletedVolumeId: currentTarget.id,
      deletedChapterIds,
      previousVolumeIds: previousVolumes.map((v) => v.id),
      remainingVolumes,
      remainingChapters,
    });
  }

  if (currentTarget.kind === 'chapter_outline' || currentTarget.kind === 'chapter_content') {
    const isGone =
      deletedChapterIds.has(currentTarget.id) || !remainingChapterIdSet.has(currentTarget.id);
    if (!isGone) return { type: 'keep' };
    const effectiveDeletedChapterIds = new Set(deletedChapterIds);
    effectiveDeletedChapterIds.add(currentTarget.id);

    const prevCh = previousChapters.find((c) => c.id === currentTarget.id);
    const prevVolId = prevCh?.volumeId ?? '';
    const isOwnerVolumeGone = Boolean(
      prevVolId && (deletedVolumeIds.has(prevVolId) || !remainingVolumeIdSet.has(prevVolId)),
    );

    if (isOwnerVolumeGone) {
      return resolvePostDeleteVolumeAction({
        currentTarget,
        deletedVolumeId: prevVolId,
        deletedChapterIds: effectiveDeletedChapterIds,
        previousVolumeIds: previousVolumes.map((v) => v.id),
        remainingVolumes,
        remainingChapters,
      });
    }

    return resolvePostDeleteChapterAction({
      currentTarget,
      deletedChapterId: currentTarget.id,
      deletedVolumeId: prevVolId,
      previousVolumeChapterIds: prevVolId
        ? previousChapters.filter((c) => c.volumeId === prevVolId).map((c) => c.id)
        : [],
      remainingVolumes,
      remainingChapters,
    });
  }

  return { type: 'keep' };
}
