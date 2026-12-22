import type { APIContext } from 'astro';
import { json, readBody } from '@/lib/api/handler';
import { isIngestAuthorized } from '@/lib/ingest/auth';
import { publishArticle, type IngestArticleInput } from '@/lib/ingest/publish';
import { cacheInvalidate } from '@/lib/cache';

export const prerender = false;

/**
 * 采集工具入库端点：POST /api/ingest/article
 *
 * 鉴权：请求头 `Authorization: Bearer <key>`、`X-API-Key` 或 `X-Ingest-Token`（也兼容 body.token），与 configs 表里的 ingest_token 比对。
 * 未配置密钥时一律拒绝。
 *
 * 幂等：分类 / 作品 / 角色已存在则复用；同标题同分类的文章已存在则更新。
 */
export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);

  if (!(await isIngestAuthorized(context.request, body))) {
    return json({ ok: false, message: '未授权' }, 401);
  }

  try {
    const result = await publishArticle(body as IngestArticleInput);
    if (!result.ok) return json({ ok: false, message: result.message }, 422);

    // 前缀不带冒号：`coser` 同时覆盖 `coser:{id}` 与 `cosers:list:*`。
    // 新建/复用作品与角色后，作品页与角色检索缓存也要一起失效。
    await cacheInvalidate('article');
    await cacheInvalidate('coser');
    await cacheInvalidate('work');
    await cacheInvalidate('character');

    return json({
      ok: true,
      id: result.id,
      url: result.url,
      created: result.created,
      status: result.status,
      coserName: result.coserName,
      coserFallback: result.coserFallback,
      workName: result.workName,
      characterName: result.characterName,
      entities: result.entities,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '入库失败';
    return json({ ok: false, message }, 500);
  }
}
