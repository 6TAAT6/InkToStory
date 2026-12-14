import { Hono } from 'hono';
import { and, desc, eq, or } from 'drizzle-orm';
import { z } from 'zod';
import { SkillScopeSchema, type SkillDTO } from '@luobi/shared';
import type { AppDb } from '../db/index.js';
import { skills } from '../db/schema.js';
import { generateId } from '../lib/crypto.js';
import { requireAuth, type AuthVariables } from '../lib/auth.js';

const CreateSkillSchema = z.object({
  scope: SkillScopeSchema.default('personal'),
  name: z.string().trim().min(1, '请输入技能名称').max(80),
  category: z.string().trim().min(1).max(40).default('正文写作'),
  description: z.string().trim().max(300).default(''),
  systemPrompt: z.string().trim().min(1, '请输入技能指令内容').max(20000),
  enabled: z.boolean().default(true),
});

const UpdateSkillSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  category: z.string().trim().min(1).max(40).optional(),
  description: z.string().trim().max(300).optional(),
  systemPrompt: z.string().trim().min(1).max(20000).optional(),
  enabled: z.boolean().optional(),
});

function toSkillDTO(row: typeof skills.$inferSelect): SkillDTO {
  return {
    id: row.id,
    scope: row.scope === 'public' ? 'public' : 'personal',
    ownerId: row.ownerId,
    name: row.name,
    category: row.category,
    description: row.description,
    systemPrompt: row.systemPrompt,
    enabled: Boolean(row.enabled),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createSkillsRoutes(db: AppDb): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', requireAuth(db));

  app.get('/', async (c) => {
    const user = c.get('currentUser');
    const rows =
      user.role === 'admin'
        ? db
            .select()
            .from(skills)
            .where(or(eq(skills.scope, 'public'), eq(skills.ownerId, user.id)))
            .orderBy(desc(skills.updatedAt))
            .all()
        : db
            .select()
            .from(skills)
            .where(
              or(
                and(eq(skills.scope, 'public'), eq(skills.enabled, true)),
                eq(skills.ownerId, user.id),
              ),
            )
            .orderBy(desc(skills.updatedAt))
            .all();

    return c.json({ skills: rows.map(toSkillDTO) });
  });

  app.post('/', async (c) => {
    const user = c.get('currentUser');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateSkillSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '技能信息不合法' }, 400);
    }

    if (parsed.data.scope === 'public' && user.role !== 'admin') {
      return c.json({ error: '只有管理员可以创建公共技能' }, 403);
    }

    const now = new Date().toISOString();
    const id = generateId();
    db.insert(skills)
      .values({
        id,
        scope: parsed.data.scope,
        ownerId: user.id,
        name: parsed.data.name,
        category: parsed.data.category,
        description: parsed.data.description,
        systemPrompt: parsed.data.systemPrompt,
        enabled: parsed.data.enabled,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const created = db.select().from(skills).where(eq(skills.id, id)).get();
    return c.json({ skill: created ? toSkillDTO(created) : null }, 201);
  });

  app.patch('/:id', async (c) => {
    const user = c.get('currentUser');
    const id = c.req.param('id');
    const existing = db.select().from(skills).where(eq(skills.id, id)).get();
    if (!existing) {
      return c.json({ error: '技能不存在' }, 404);
    }
    if (existing.scope === 'public' && user.role !== 'admin') {
      return c.json({ error: '只有管理员可以修改公共技能' }, 403);
    }
    if (existing.scope !== 'public' && existing.ownerId !== user.id) {
      return c.json({ error: '无权修改他人个人技能' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateSkillSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '修改参数无效' }, 400);
    }

    db.update(skills)
      .set({
        ...parsed.data,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(skills.id, id))
      .run();

    const updated = db.select().from(skills).where(eq(skills.id, id)).get();
    return c.json({ skill: updated ? toSkillDTO(updated) : null });
  });

  app.delete('/:id', async (c) => {
    const user = c.get('currentUser');
    const id = c.req.param('id');
    const existing = db.select().from(skills).where(eq(skills.id, id)).get();
    if (!existing) {
      return c.json({ error: '技能不存在' }, 404);
    }
    if (existing.scope === 'public' && user.role !== 'admin') {
      return c.json({ error: '只有管理员可以删除公共技能' }, 403);
    }
    if (existing.scope !== 'public' && existing.ownerId !== user.id) {
      return c.json({ error: '无权删除他人个人技能' }, 403);
    }

    db.delete(skills).where(eq(skills.id, id)).run();
    return c.json({ ok: true });
  });

  return app;
}
