import {cacheDel,cacheKey,cacheInvalidate} from '@/lib/cache';
import {reward,setPreference,updateProgress} from '@/lib/foode';
import { redeemGallery } from '@/lib/membership';
import { randomBytes } from 'node:crypto';
import type { APIContext } from 'astro';
import { getDb } from '@/lib/db/client';
import { json, readBody, requireAuth, localeOf } from '@/lib/api/handler';
import { getPublicConfig } from '@/lib/api/endpoints';
import { award, notify } from '@/lib/community';
import { isAdmin } from '@/lib/auth/session';

export async function POST(ctx: APIContext) {
  const { session, response } = await requireAuth(ctx);
  if (response) return response;
  const db = getDb();
  if (!db || !session.user) return json({ ok: false }, 503);
  const userId = BigInt(session.user.id);
  const admin = isAdmin(session.user);
  const body = await readBody(ctx);
  const en = localeOf(ctx, body) === 'en';
  const fail = (message = en ? 'Action unavailable' : '操作不可用或记录已更新') =>
    json({ ok: false, message }, 422);
  const done = (message = en ? 'Saved' : '操作成功') => json({ ok: true, reload: true, message });
  const id = /^[1-9]\d{0,17}$/.test(String(body.id)) ? BigInt(String(body.id)) : 0n;
  const action = String(body.action);
  const cfg = await getPublicConfig();
  switch (action) {
    case 'pushRegister': case 'pushRemove': {
      const token=String(body.token||'');
      if(!/^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]{10,200}\]$/.test(token))return fail();
      if(action==='pushRemove')await db.$executeRawUnsafe('DELETE FROM foode.devices WHERE user_id=$1 AND token=$2',userId,token);
      else await db.$executeRawUnsafe('INSERT INTO foode.devices(token,user_id) VALUES($1,$2) ON CONFLICT(token) DO UPDATE SET user_id=excluded.user_id,updated_at=now()',token,userId);
      return done();
    }
    case 'rights': case 'takedown': {
      if(!admin||!id)return fail();
      const ref=String(body.value||'').trim();
      if(!ref||ref.length>500)return fail();
      await db.$transaction(async tx=>{
        if(action==='takedown')await tx.article.update({where:{id},data:{status:'DRAFT'}});
        else await tx.$executeRawUnsafe('INSERT INTO foode.rights(article_id,reference,editor) VALUES($1,$2,$3) ON CONFLICT(article_id) DO UPDATE SET reference=excluded.reference,editor=excluded.editor,updated_at=now()',id,ref,userId);
        await tx.$executeRawUnsafe('INSERT INTO foode.audit(actor,action,status,elapsed_ms,reason) VALUES($1,$2,200,0,$3)',userId,action+' #'+id,ref);
      });
      if(action==='takedown')await cacheInvalidate('article:');
      return done();
    }
    case 'progress':
      return json({ok:!!id && await db.$transaction(tx=>updateProgress(tx,userId,id,Number(body.page)))});
    case 'checkIn': case 'profileReward': case 'readReward': case 'dayPass':
      if(!await db.$transaction(tx=>reward(tx,userId,action,Number(body.cost))))return fail(en?'Check requirements or previous claims':'未满足条件或已领取');
      await cacheDel(cacheKey.user(Number(userId)));
      return done();
    case 'hide': case 'restore': case 'folder': case 'follow': case 'unfollow': case 'frame':
      return await db.$transaction(tx=>setPreference(tx,userId,action,id,String(body.value??'').trim())) ? done() : fail();
    case 'redeemGallery': {
      if (!id) return fail();
      const result = await db.$transaction((tx) => redeemGallery(tx, userId, id, Number(body.cost)));
      if (result === 'insufficient') return fail(en ? 'Insufficient points' : '积分不足');
      if (result === 'price') return fail(en ? 'Price changed. Refresh this page.' : '兑换设置已变更，请刷新页面');
      if (result === 'unavailable') return fail();
      if (result !== 'redeemed') return done(en ? 'Already unlocked' : '已解锁，无需扣分');
      return done(en ? 'Gallery unlocked' : '图集兑换成功');
    }
    case 'read':
      if (!id) return fail();
      await db.message.updateMany({ where: { id, userId }, data: { isRead: true } });
      return done();
    case 'readAll':
      await db.message.updateMany({ where: { userId, isRead: false }, data: { isRead: true } });
      return done();
    case 'invite':
      if (!cfg.invite_code_enabled) return fail();
      if ((await db.invite.count({ where: { inviterId: userId, usedAt: null } })) >= 100)
        return fail('请先撤销未使用的邀请码');
      await db.invite.create({ data: { inviterId: userId, code: randomBytes(10).toString('hex') } });
      return done();
    case 'revoke':
      if (!id) return fail();
      return (
        await db.invite.deleteMany({
          where: { id, usedAt: null, usedById: null, ...(admin ? {} : { inviterId: userId }) },
        })
      ).count
        ? done()
        : fail();
    case 'report': {
      const targetType = String(body.targetType);
      const reason = String(body.reason ?? '').trim();
      if (!id || !reason || reason.length > 500) return fail();
      const exists =
        targetType === 'article'
          ? await db.article.findUnique({ where: { id, status: 'PUBLISHED' } })
          : targetType === 'comment'
            ? await db.comment.findUnique({ where: { id, status: 'VISIBLE' } })
            : null;
      if (!exists) return fail();
      const data = { targetType, targetId: id, userId };
      if (await db.report.findFirst({ where: { ...data, status: 'PENDING' } }))
        return fail(en ? 'Already reported' : '已提交，请等待处理');
      await db.report.create({ data: { ...data, reason } });
      return json({
        ok: true,
        message: en ? 'Report submitted' : '举报已提交',
        redirect: (en ? '/en' : '') + '/profile/center?tab=reports',
      });
    }
    case 'resolve':
    case 'reject': {
      if (!admin || !id) return fail();
      const status = action === 'resolve' ? 'RESOLVED' : 'REJECTED';
      const changed = await db.$transaction(async (tx) => {
        const result = await tx.report.updateMany({
          where: { id, status: 'PENDING' },
          data: { status },
        });
        if (!result.count) return false;
        const report = await tx.report.findUniqueOrThrow({ where: { id } });
        await notify(
          tx,
          report.userId,
          'SYSTEM',
          '举报处理结果',
          '#' + id + (status === 'RESOLVED' ? ' 已处理' : ' 未采纳'),
        );
        return true;
      });
      return changed ? done() : fail();
    }
    case 'activity': {
      const name = String(body.name ?? '').trim();
      const points = Number(body.points);
      if (
        !admin ||
        !name ||
        name.length > 80 ||
        !Number.isInteger(points) ||
        points < 1 ||
        points > 100000
      )
        return fail();
      await db.pointsActivity.create({ data: { name, points, type: 'CLAIM' } });
      return done();
    }
    case 'closeActivity':
      if (!admin || !id) return fail();
      await db.pointsActivity.updateMany({ where: { id, type: 'CLAIM' }, data: { isActive: false } });
      return done();
    case 'claim': {
      const claimed = await db.$transaction(async (tx) => {
        const activity = await tx.pointsActivity.findUnique({
          where: { id, type: 'CLAIM', isActive: true },
        });
        if (!activity) return false;
        return award(tx, userId, 'claim:' + userId + ':' + id, activity.name, activity.points);
      });
      return claimed ? done() : fail(en ? 'Already claimed or ended' : '已领取或活动已结束');
    }
    case 'message': {
      const content = String(body.content ?? '').trim();
      if (
        !admin ||
        !id ||
        !content ||
        content.length > 1000 ||
        !(await db.user.findUnique({ where: { id } }))
      )
        return fail();
      return (await notify(db, id, 'SYSTEM', '系统消息', content))
        ? done()
        : fail(en ? 'This user disabled notifications' : '对方未开启系统通知');
    }
    default:
      return fail();
  }
}
