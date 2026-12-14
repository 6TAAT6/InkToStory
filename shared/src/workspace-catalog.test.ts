import { describe, expect, it } from 'vitest';
import {
  resolveBatchDeleteNavigationAction,
  resolvePostDeleteChapterAction,
  resolvePostDeleteVolumeAction,
  resolveTargetVolumeId,
} from './workspace-catalog.js';

const volumes = [{ id: 'vol-1' }, { id: 'vol-2' }, { id: 'vol-3' }];
const chapters = [
  { id: 'ch-1', volumeId: 'vol-1' },
  { id: 'ch-2', volumeId: 'vol-1' },
  { id: 'ch-3', volumeId: 'vol-2' },
];

describe('resolveTargetVolumeId（新增章/章纲目标卷守卫）', () => {
  it('选中第2卷卷纲后新增章纲时，必须归属第2卷，绝不能受旧 activeChapter（第1卷）影响', () => {
    const resolved = resolveTargetVolumeId({
      target: { kind: 'volume_outline', id: 'vol-2' },
      volumes,
      chapters,
      selectedVolumeId: 'vol-1', // 即便旧 selectedVolumeId 滞后，当前正在看第2卷卷纲也必须以卷纲为准
      activeChapterVolumeId: 'vol-1',
    });
    expect(resolved).toBe('vol-2');
  });

  it('显式指定卷内新增按钮（explicitVolumeId）时，优先落入指定卷', () => {
    const resolved = resolveTargetVolumeId({
      explicitVolumeId: 'vol-3',
      target: { kind: 'volume_outline', id: 'vol-2' },
      volumes,
      chapters,
      selectedVolumeId: 'vol-1',
      activeChapterVolumeId: 'vol-1',
    });
    expect(resolved).toBe('vol-3');
  });

  it('新建第3卷后未离开正文第1卷章节时，selectedVolumeId 指向第3卷则新增章落入第3卷', () => {
    const resolved = resolveTargetVolumeId({
      target: { kind: 'chapter_content', id: 'ch-1' },
      volumes,
      chapters,
      selectedVolumeId: 'vol-3',
      activeChapterVolumeId: 'vol-1',
    });
    expect(resolved).toBe('vol-3');
  });

  it('停留在第2卷某章章纲且未另选其他卷时，新增章纲落入第2卷', () => {
    const resolved = resolveTargetVolumeId({
      target: { kind: 'chapter_outline', id: 'ch-3' },
      volumes,
      chapters,
      selectedVolumeId: null,
      activeChapterVolumeId: 'vol-1',
    });
    expect(resolved).toBe('vol-2');
  });

  it('已选卷被删除后自动回退到有效归属或最后一卷，不会返回无效 volumeId', () => {
    const resolved = resolveTargetVolumeId({
      explicitVolumeId: 'vol-deleted',
      target: { kind: 'work_detail' },
      volumes,
      chapters,
      selectedVolumeId: 'vol-deleted',
      activeChapterVolumeId: 'vol-deleted',
    });
    expect(resolved).toBe('vol-3');
  });

  it('无任何分卷时返回 null', () => {
    expect(
      resolveTargetVolumeId({
        target: { kind: 'work_detail' },
        volumes: [],
        chapters: [],
      }),
    ).toBeNull();
  });
});

describe('resolvePostDeleteChapterAction（删章后回位守卫）', () => {
  it('删除非当前查看章节时，保持原视图不动', () => {
    const action = resolvePostDeleteChapterAction({
      currentTarget: { kind: 'volume_outline', id: 'vol-2' },
      deletedChapterId: 'ch-1',
      deletedVolumeId: 'vol-1',
      previousVolumeChapterIds: ['ch-1', 'ch-2'],
      remainingVolumes: volumes,
      remainingChapters: [
        { id: 'ch-2', volumeId: 'vol-1' },
        { id: 'ch-3', volumeId: 'vol-2' },
      ],
    });
    expect(action).toEqual({ type: 'keep' });
  });

  it('在章纲模式下删除当前章时，保持章纲模式并优先切往同卷下一章', () => {
    const action = resolvePostDeleteChapterAction({
      currentTarget: { kind: 'chapter_outline', id: 'ch-1' },
      deletedChapterId: 'ch-1',
      deletedVolumeId: 'vol-1',
      previousVolumeChapterIds: ['ch-1', 'ch-2'],
      remainingVolumes: volumes,
      remainingChapters: [
        { id: 'ch-2', volumeId: 'vol-1' },
        { id: 'ch-3', volumeId: 'vol-2' },
      ],
    });
    expect(action).toEqual({ type: 'open_chapter', chapterId: 'ch-2', mode: 'outline' });
  });

  it('在章纲模式下删除同卷最后一章时，回退到该卷卷纲而不是强切正文', () => {
    const action = resolvePostDeleteChapterAction({
      currentTarget: { kind: 'chapter_outline', id: 'ch-3' },
      deletedChapterId: 'ch-3',
      deletedVolumeId: 'vol-2',
      previousVolumeChapterIds: ['ch-3'],
      remainingVolumes: volumes,
      remainingChapters: [
        { id: 'ch-1', volumeId: 'vol-1' },
        { id: 'ch-2', volumeId: 'vol-1' },
      ],
    });
    expect(action).toEqual({
      type: 'switch_target',
      target: { kind: 'volume_outline', id: 'vol-2' },
    });
  });

  it('在正文模式下删除全书最后一章时，回退到作品详情', () => {
    const action = resolvePostDeleteChapterAction({
      currentTarget: { kind: 'chapter_content', id: 'ch-1' },
      deletedChapterId: 'ch-1',
      deletedVolumeId: 'vol-1',
      previousVolumeChapterIds: ['ch-1'],
      remainingVolumes: [{ id: 'vol-1' }],
      remainingChapters: [],
    });
    expect(action).toEqual({
      type: 'switch_target',
      target: { kind: 'work_detail' },
    });
  });
});

describe('resolvePostDeleteVolumeAction（删卷后回位守卫）', () => {
  it('删除非当前所在分卷时，保持原视图不动', () => {
    const action = resolvePostDeleteVolumeAction({
      currentTarget: { kind: 'volume_outline', id: 'vol-1' },
      deletedVolumeId: 'vol-2',
      deletedChapterIds: new Set(['ch-3']),
      previousVolumeIds: ['vol-1', 'vol-2', 'vol-3'],
      remainingVolumes: [{ id: 'vol-1' }, { id: 'vol-3' }],
      remainingChapters: [
        { id: 'ch-1', volumeId: 'vol-1' },
        { id: 'ch-2', volumeId: 'vol-1' },
      ],
    });
    expect(action).toEqual({ type: 'keep' });
  });

  it('删除正在查看的卷纲时，切往相邻分卷卷纲', () => {
    const action = resolvePostDeleteVolumeAction({
      currentTarget: { kind: 'volume_outline', id: 'vol-2' },
      deletedVolumeId: 'vol-2',
      deletedChapterIds: new Set(['ch-3']),
      previousVolumeIds: ['vol-1', 'vol-2', 'vol-3'],
      remainingVolumes: [{ id: 'vol-1' }, { id: 'vol-3' }],
      remainingChapters: [
        { id: 'ch-1', volumeId: 'vol-1' },
        { id: 'ch-2', volumeId: 'vol-1' },
      ],
    });
    expect(action).toEqual({
      type: 'switch_target',
      target: { kind: 'volume_outline', id: 'vol-3' },
    });
  });

  it('删除正在编辑正文的章节所属分卷时，切往剩余首章正文', () => {
    const action = resolvePostDeleteVolumeAction({
      currentTarget: { kind: 'chapter_content', id: 'ch-3' },
      deletedVolumeId: 'vol-2',
      deletedChapterIds: new Set(['ch-3']),
      previousVolumeIds: ['vol-1', 'vol-2'],
      remainingVolumes: [{ id: 'vol-1' }],
      remainingChapters: [{ id: 'ch-1', volumeId: 'vol-1' }],
    });
    expect(action).toEqual({
      type: 'open_chapter',
      chapterId: 'ch-1',
      mode: 'content',
    });
  });

  it('删除最后一卷卷纲时，回退到本书总纲', () => {
    const action = resolvePostDeleteVolumeAction({
      currentTarget: { kind: 'volume_outline', id: 'vol-1' },
      deletedVolumeId: 'vol-1',
      deletedChapterIds: new Set(['ch-1', 'ch-2']),
      previousVolumeIds: ['vol-1'],
      remainingVolumes: [],
      remainingChapters: [],
    });
    expect(action).toEqual({
      type: 'switch_target',
      target: { kind: 'work_outline' },
    });
  });
});

describe('resolveBatchDeleteNavigationAction（批量删卷与双卷撤销新建回位守卫）', () => {
  it('批量删除卷 A 和卷 B 时，正在查看第二个被删卷 B 也必须退出并切往剩余相邻卷', () => {
    const action = resolveBatchDeleteNavigationAction({
      currentTarget: { kind: 'volume_outline', id: 'vol-2' },
      deletedVolumeIds: new Set(['vol-1', 'vol-2']),
      deletedChapterIds: new Set(['ch-1', 'ch-2', 'ch-3']),
      previousVolumes: [{ id: 'vol-1' }, { id: 'vol-2' }, { id: 'vol-3' }],
      previousChapters: [
        { id: 'ch-1', volumeId: 'vol-1' },
        { id: 'ch-2', volumeId: 'vol-1' },
        { id: 'ch-3', volumeId: 'vol-2' },
        { id: 'ch-4', volumeId: 'vol-3' },
      ],
      remainingVolumes: [{ id: 'vol-3' }],
      remainingChapters: [{ id: 'ch-4', volumeId: 'vol-3' }],
    });
    expect(action).toEqual({
      type: 'switch_target',
      target: { kind: 'volume_outline', id: 'vol-3' },
    });
  });

  it('批量撤销新建两卷（全部删除）且正在查看第二卷卷纲时，安全退回本书总纲', () => {
    const action = resolveBatchDeleteNavigationAction({
      currentTarget: { kind: 'volume_outline', id: 'vol-b' },
      deletedVolumeIds: new Set(['vol-a', 'vol-b']),
      deletedChapterIds: new Set(),
      previousVolumes: [{ id: 'vol-a' }, { id: 'vol-b' }],
      previousChapters: [],
      remainingVolumes: [],
      remainingChapters: [],
    });
    expect(action).toEqual({
      type: 'switch_target',
      target: { kind: 'work_outline' },
    });
  });

  it('正在查看批量被删第二卷内的章节正文时，即使 deletedVolumeIds 顺序在前也准确切往剩余首章正文', () => {
    const action = resolveBatchDeleteNavigationAction({
      currentTarget: { kind: 'chapter_content', id: 'ch-b1' },
      deletedVolumeIds: new Set(['vol-a', 'vol-b']),
      deletedChapterIds: new Set(['ch-a1', 'ch-b1']),
      previousVolumes: [{ id: 'vol-a' }, { id: 'vol-b' }, { id: 'vol-c' }],
      previousChapters: [
        { id: 'ch-a1', volumeId: 'vol-a' },
        { id: 'ch-b1', volumeId: 'vol-b' },
        { id: 'ch-c1', volumeId: 'vol-c' },
      ],
      remainingVolumes: [{ id: 'vol-c' }],
      remainingChapters: [{ id: 'ch-c1', volumeId: 'vol-c' }],
    });
    expect(action).toEqual({
      type: 'open_chapter',
      chapterId: 'ch-c1',
      mode: 'content',
    });
  });
});
