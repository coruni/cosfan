/**
 * 本地数据库种子数据。
 *
 * 用法：npm run seed（需先在 .env 配好 DATABASE_URL，并已执行 prisma db push）
 * 特性：幂等 —— 每次执行按唯一键 upsert，不会产生重复数据。
 */
import 'dotenv/config';
import { Client } from 'pg';
import { hash } from 'bcryptjs';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/cosfan';

/** ---------------------------------------------------------------- 基础数据 */

const ROLES = [
  { name: 'super-admin', label: '超级管理员' },
  { name: 'admin', label: '管理员' },
  { name: 'editor', label: '内容编辑' },
  { name: 'user', label: '普通用户' },
];

const PERMISSIONS = [
  { code: 'article:read', name: '查看文章', group: 'content' },
  { code: 'article:write', name: '编辑文章', group: 'content' },
  { code: 'article:delete', name: '删除文章', group: 'content' },
  { code: 'category:write', name: '管理 Coser', group: 'content' },
  { code: 'work:write', name: '管理作品', group: 'content' },
  { code: 'character:write', name: '管理角色', group: 'content' },
  { code: 'user:read', name: '查看用户', group: 'user' },
  { code: 'user:write', name: '编辑用户', group: 'user' },
  { code: 'order:read', name: '查看订单', group: 'order' },
  { code: 'config:write', name: '修改系统配置', group: 'system' },
];

const CATEGORIES = [
  { name: '星野酱', slug: 'hoshino', description: '元气系 Coser，擅长游戏角色还原，代表作原神系列。', sort: 100 },
  { name: '白狐 sama', slug: 'whitefox', description: '冷艳风格，主攻和风与制服系作品。', sort: 95 },
  { name: '琉璃月', slug: 'liuli', description: '古风与国风见长，服化道细节控。', sort: 90 },
  { name: '千夏 Chika', slug: 'chika', description: '清新校园风，日常系角色还原度高。', sort: 85 },
  { name: '夜莺 Nightingale', slug: 'nightingale', description: '暗黑哥特风格，灯光与氛围营造见长。', sort: 80 },
  { name: '桃夭 Momo', slug: 'momo', description: '甜美系少女，擅长萌系角色。', sort: 75 },
  { name: '霧島 Kirishima', slug: 'kirishima', description: '硬核机甲与军事题材爱好者。', sort: 70 },
  { name: '阿狸 Ali', slug: 'ali', description: '多风格尝试，偏欧美奇幻角色。', sort: 65 },
];

const WORKS = [
  {
    name: '原神',
    description: '米哈游开放世界 RPG，角色设计跨度极广。',
    characters: ['甘雨', '雷电将军', '胡桃', '纳西妲', '八重神子'],
  },
  {
    name: '崩坏：星穹铁道',
    description: '米哈游银河冒险 RPG，科幻与幻想融合。',
    characters: ['花火', '黑天鹅', '黄泉', '流萤'],
  },
  {
    name: '蔚蓝档案',
    description: '校园战术 RPG，明亮清爽的美术风格。',
    characters: ['白子', '优香', '阿罗娜', '美游'],
  },
  {
    name: '明日方舟',
    description: '末日废土策略游戏，机能风服饰为主。',
    characters: ['能天使', '陈', '棘刺', '浊心斯卡蒂'],
  },
  {
    name: '更衣人偶坠入爱河',
    description: '以 Cosplay 为主题的恋爱喜剧动画。',
    characters: ['喜多川海梦', '黑江雫'],
  },
  {
    name: '葬送的芙莉莲',
    description: '长寿精灵视角的奇幻公路故事。',
    characters: ['芙莉莲', '菲伦', '阿乌拉'],
  },
];

/** ---------------------------------------------------------------- 工具 */

function pick(list, index) {
  return list[index % list.length];
}

function image(seed, w = 800, h = 1200) {
  return `https://picsum.photos/seed/${encodeURIComponent(seed)}/${w}/${h}`;
}

function articleTitle(coser, work, character, i) {
  const suffix = ['图集', '写真', '室外特辑', '棚拍记录', '限定版'][i % 5];
  return `${coser} - 《${work}》${character} ${suffix}`;
}

/** ---------------------------------------------------------------- 主流程 */

async function main() {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  console.log('[seed] 已连接数据库');

  try {
    await client.query('BEGIN');

    // ---- 角色与权限
    for (const role of ROLES) {
      await client.query(
        `INSERT INTO roles (name, label) VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET label = EXCLUDED.label`,
        [role.name, role.label],
      );
    }
    for (const perm of PERMISSIONS) {
      await client.query(
        `INSERT INTO permissions (code, name, "group") VALUES ($1, $2, $3)
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, "group" = EXCLUDED."group"`,
        [perm.code, perm.name, perm.group],
      );
    }
    // 管理员拥有全部权限
    for (const roleName of ['super-admin', 'admin']) {
      await client.query(
        `INSERT INTO role_permissions (role_id, permission_id)
         SELECT r.id, p.id FROM roles r CROSS JOIN permissions p WHERE r.name = $1
         ON CONFLICT DO NOTHING`,
        [roleName],
      );
    }
    await client.query(
      `INSERT INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code IN ('article:read', 'article:write', 'category:write', 'work:write', 'character:write')
       WHERE r.name = 'editor'
       ON CONFLICT DO NOTHING`,
    );
    console.log('[seed] 角色 / 权限就绪');

    // ---- 用户
    const adminHash = await hash('admin123', 10);
    const demoHash = await hash('user123', 10);

    const users = [
      { username: 'admin', nickname: '站长', email: 'admin@cosfan.local', hash: adminHash, role: 'super-admin' },
      { username: 'editor', nickname: '内容编辑', email: 'editor@cosfan.local', hash: adminHash, role: 'editor' },
      { username: 'demo', nickname: '示例用户', email: 'demo@cosfan.local', hash: demoHash, role: 'user' },
    ];

    const userIds = {};
    for (const user of users) {
      const result = await client.query(
        `INSERT INTO users (username, nickname, email, password_hash, status, points, wallet, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'ACTIVE', 100, 0, NOW(), NOW())
         ON CONFLICT (username) DO UPDATE SET nickname = EXCLUDED.nickname
         RETURNING id`,
        [user.username, user.nickname, user.email, user.hash],
      );
      userIds[user.username] = result.rows[0].id;
      await client.query(
        `INSERT INTO user_roles (user_id, role_id)
         SELECT $1::bigint, id FROM roles WHERE name = $2
         ON CONFLICT DO NOTHING`,
        [result.rows[0].id, user.role],
      );
    }
    console.log('[seed] 用户就绪：admin / editor / demo');

    // ---- Coser 分类
    const coserIds = {};
    for (const category of CATEGORIES) {
      const result = await client.query(
        `INSERT INTO categories (name, slug, description, avatar, cover, background, sort, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ENABLED', NOW(), NOW())
         ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description
         RETURNING id`,
        [
          category.name,
          category.slug,
          category.description,
          image(`${category.slug}-avatar`, 400, 400),
          image(`${category.slug}-cover`, 1200, 600),
          image(`${category.slug}-bg`, 1600, 500),
          category.sort,
        ],
      );
      coserIds[category.name] = result.rows[0].id;
    }
    console.log(`[seed] Coser 分类 ${CATEGORIES.length} 个`);

    // ---- 作品与角色
    const workChars = [];
    for (let wi = 0; wi < WORKS.length; wi += 1) {
      const work = WORKS[wi];
      let workId;
      const existing = await client.query('SELECT id FROM works WHERE name = $1', [work.name]);
      if (existing.rows.length > 0) {
        workId = existing.rows[0].id;
        await client.query('UPDATE works SET description = $2, cover = COALESCE(cover, $3) WHERE id = $1', [
          workId,
          work.description,
          image(`work-${wi}`, 800, 450),
        ]);
      } else {
        const inserted = await client.query(
          `INSERT INTO works (name, description, cover, avatar, sort, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'ENABLED', NOW(), NOW()) RETURNING id`,
          [work.name, work.description, image(`work-${wi}`, 800, 450), image(`work-${wi}-av`, 300, 300), 100 - wi * 5],
        );
        workId = inserted.rows[0].id;
      }

      for (let ci = 0; ci < work.characters.length; ci += 1) {
        const characterName = work.characters[ci];
        const found = await client.query(
          'SELECT id FROM characters WHERE name = $1 AND work_id = $2',
          [characterName, workId],
        );
        let characterId;
        if (found.rows.length > 0) {
          characterId = found.rows[0].id;
        } else {
          const inserted = await client.query(
            `INSERT INTO characters (name, avatar, sort, work_id)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [characterName, image(`char-${wi}-${ci}`, 300, 300), 100 - ci * 5, workId],
          );
          characterId = inserted.rows[0].id;
        }
        workChars.push({ workId, workName: work.name, characterId, characterName });
      }
    }
    console.log(`[seed] 作品 ${WORKS.length} 部 / 角色 ${workChars.length} 个`);

    // ---- 文章
    const tags = ['精选', '高清', '合集', '新人', '热门', '连载', '室外', '棚拍'];
    const tagIds = {};
    for (const name of tags) {
      const result = await client.query(
        `INSERT INTO tags (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        [name],
      );
      tagIds[name] = result.rows[0].id;
    }

    const ARTICLES = 30;
    let articleCount = 0;
    for (let i = 0; i < ARTICLES; i += 1) {
      const category = pick(CATEGORIES, i);
      const combo = pick(workChars, i * 3 + 1);
      const title = articleTitle(category.name, combo.workName, combo.characterName, i);

      const exists = await client.query('SELECT id FROM articles WHERE title = $1', [title]);
      if (exists.rows.length > 0) continue;

      const imageCount = 6 + (i % 5);
      const images = Array.from({ length: imageCount }, (_, k) =>
        image(`a${i}-${k}`, 800, 1200),
      );

      const inserted = await client.query(
        `INSERT INTO articles
           (title, summary, content, cover, views, likes, favorite_count, comment_count,
            image_count, status, type, is_nsfw, sort, author_id, coser_id, work_id, character_id,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PUBLISHED', $10, false, $11, $12, $13, $14, $15,
                 NOW() - ($16 || ' hours')::interval, NOW() - ($16 || ' hours')::interval)
         RETURNING id`,
        [
          title,
          `${category.name} 演绎《${combo.workName}》中的 ${combo.characterName}，共 ${imageCount} 张高清图，含服化道细节与实拍花絮。`,
          `<p>本次企划由 ${category.name} 出镜，取景于城郊旧仓库与天台，全程自然光拍摄。</p><p>服饰为手工制作，前后修改三版，力求还原原作配色与纹样。</p>`,
          images[0],
          1200 + ((i * 137) % 8600),
          80 + ((i * 53) % 900),
          10 + ((i * 17) % 200),
          3 + ((i * 7) % 40),
          imageCount,
          ['mixed', 'photo', 'video'][i % 3],
          200 - i,
          userIds.admin,
          coserIds[category.name],
          combo.workId,
          combo.characterId,
          i * 6,
        ],
      );
      const articleId = inserted.rows[0].id;

      for (let k = 0; k < images.length; k += 1) {
        await client.query(
          'INSERT INTO article_images (article_id, url, width, height, sort) VALUES ($1, $2, $3, $4, $5)',
          [articleId, images[k], 800, 1200, k],
        );
      }

      // 每篇 2 个网盘下载
      await client.query(
        `INSERT INTO downloads (article_id, type, url, extraction_code, password)
         VALUES ($1, 'baidu', $2, $3, NULL), ($1, 'quark', $4, $5, NULL)`,
        [
          articleId,
          `https://pan.baidu.com/s/1${String(articleId).padStart(9, '0')}`,
          `${1000 + Number(articleId)}`,
          `https://pan.quark.cn/s/${String(articleId).padStart(12, '0')}`,
          `${2000 + Number(articleId)}`,
        ],
      );

      for (const tagName of [pick(tags, i), pick(tags, i + 3)]) {
        await client.query(
          'INSERT INTO article_tags (article_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [articleId, tagIds[tagName]],
        );
      }

      // 前 12 篇造点评论
      if (i < 12) {
        const comments = 2 + (i % 3);
        for (let c = 0; c < comments; c += 1) {
          await client.query(
            `INSERT INTO comments (article_id, user_id, content, likes, status, created_at)
             VALUES ($1, $2, $3, $4, 'VISIBLE', NOW() - ($5 || ' hours')::interval)`,
            [
              articleId,
              [userIds.demo, userIds.editor, userIds.admin][c % 3],
              ['还原度真的高，服饰细节绝了。', '求这套的购买链接～', '灯光和构图都很舒服，收藏了。', '期待下一期同角色'][
                (i + c) % 4
              ],
              3 + ((i + c) % 30),
              20 + c * 5,
            ],
          );
        }
      }

      articleCount += 1;
    }
    console.log(`[seed] 文章新增 ${articleCount} 篇（已存在的跳过）`);

    // ---- 站点配置
    const configs = [
      // site
      ['site_name', 'CosFan', 'site', '站点名称'],
      ['site_subtitle', '高质量 Coser 图集与同人作品库', 'site', '副标题'],
      ['site_description', 'CosFan 收录优质 Coser 图集、作品角色资料与下载资源，支持按作品与角色检索。', 'site', '站点描述'],
      ['site_keywords', 'cosplay,coser,图集,二次元,同人', 'site', '站点关键词'],
      ['site_logo', '/favicon.svg', 'site', '站点 Logo'],
      ['site_favicon', '/favicon.ico', 'site', '站点图标'],
      ['site_icp', '', 'site', 'ICP 备案号'],
      // user
      ['user_registration_enabled', 'true', 'user', '是否开放注册'],
      ['user_email_verification', 'false', 'user', '注册是否需邮箱验证'],
      ['user_default_avatar', '', 'user', '默认头像'],
      // membership
      ['membership_price_1m', '9.9', 'membership', '月卡价格'],
      ['membership_price_3m', '25.9', 'membership', '季卡价格'],
      ['membership_price_6m', '45.9', 'membership', '半年卡价格'],
      ['membership_price_12m', '79.9', 'membership', '年卡价格'],
      ['membership_price_lifetime', '199', 'membership', '永久会员价格'],
      // content
      ['content_list_require_login', 'false', 'content', '列表页是否需登录'],
      ['content_default_nsfw', 'false', 'content', '默认标记为 NSFW'],
      ['content_comment_audit', 'false', 'content', '评论是否需审核'],
      ['content_nsfw_blur_min_exposure', 'PARTIAL', 'content', '生成烘焙模糊图的最低暴露等级（OFF 关闭 / PARTIAL 部分暴露以上 / EXPLICIT 仅明确裸露）'],
      // payment —— 开关
      ['payment_alipay_enabled', 'true', 'payment', '启用支付宝'],
      ['payment_wechat_enabled', 'true', 'payment', '启用微信支付'],
      ['payment_epay_enabled', 'false', 'payment', '启用易支付'],
      ['payment_epay_alipay_enabled', 'false', 'payment', '易支付-支付宝'],
      ['payment_epay_wxpay_enabled', 'false', 'payment', '易支付-微信'],
      ['payment_epay_usdt_enabled', 'false', 'payment', '易支付-USDT'],
      // payment —— 回调（三种渠道共用）
      ['payment_notify_url', '', 'payment', '支付回调 URL（异步通知）'],
      ['payment_return_url', '', 'payment', '支付返回 URL（同步跳回）'],
      // payment —— 支付宝
      ['payment_alipay_app_id', '', 'payment', '支付宝 AppID'],
      ['payment_alipay_gateway', 'https://openapi.alipay.com/gateway.do', 'payment', '支付宝网关'],
      ['payment_alipay_private_key', '', 'payment', '支付宝应用私钥'],
      ['payment_alipay_public_key', '', 'payment', '支付宝公钥'],
      // payment —— 微信
      ['payment_wechat_app_id', '', 'payment', '微信 AppID'],
      ['payment_wechat_mch_id', '', 'payment', '微信商户号'],
      ['payment_wechat_serial_no', '', 'payment', '微信证书序列号'],
      ['payment_wechat_api_key', '', 'payment', '微信支付 APIv3 密钥'],
      ['payment_wechat_private_key', '', 'payment', '微信支付商户私钥'],
      ['payment_wechat_public_key', '', 'payment', '微信支付平台公钥'],
      // payment —— 易支付
      ['payment_epay_gateway', '', 'payment', '易支付网关地址'],
      ['payment_epay_app_id', '', 'payment', '易支付 AppID（商户号）'],
      ['payment_epay_app_key', '', 'payment', '易支付 AppKey（商户密钥）'],
      ['payment_epay_notify_url', '', 'payment', '易支付回调 URL'],
      // seo
      ['seo_home_keywords', 'coser 图集,cosplay 写真,二次元图库', 'seo', '首页关键词'],
      ['seo_article_page_keywords', 'coser,图集,作品,角色', 'seo', '详情页关键词'],
      ['seo_long_tail_keywords', '原神 coser 图集,蔚蓝档案 cosplay,星穹铁道 写真', 'seo', '长尾关键词'],
      // advertisement
      ['ad_homepage_content', '', 'advertisement', '首页广告代码'],
      ['ad_homepage_position', 'top', 'advertisement', '首页广告位置'],
      ['ad_article_top_content', '', 'advertisement', '详情页顶部广告'],
      ['ad_article_bottom_content', '', 'advertisement', '详情页底部广告'],
      ['ad_global_content', '', 'advertisement', '全站广告代码'],
      ['ad_global_position', 'bottom', 'advertisement', '全站广告位置'],
      ['ad_global_style', '', 'advertisement', '全站广告样式'],
      // security
      ['turnstile_enabled', 'false', 'security', '启用 Turnstile 人机校验'],
      ['turnstile_site_key', '', 'security', 'Turnstile Site Key'],
      ['turnstile_secret_key', '', 'security', 'Turnstile Secret Key'],
      // storage
      ['storage_mode', 'local', 'storage', '图片上传存储方式：local 本地 uploads/ / s3 多 S3 轮询'],
      ['storage_s3_backends', '[]', 'storage', 'S3 后端列表 JSON（含密钥，仅管理员可见）'],
      ['storage_s3_fallback_local', 'true', 'storage', '所有 S3 已满或不可用时回退本地 uploads/'],
      // invite
      ['invite_code_enabled', 'false', 'invite', '启用邀请码'],
      ['invite_code_required', 'false', 'invite', '注册必须填邀请码'],
      // audit
      ['audit_article_enabled', 'false', 'audit', '文章需审核'],
      ['audit_comment_enabled', 'false', 'audit', '评论需审核'],
      // commission / favorite / app / system 的最小占位
      ['commission_rate', '0', 'commission', '分销比例'],
      ['favorite_enabled', 'true', 'favorite', '启用收藏'],
      ['app_download_url', '', 'app', 'App 下载地址'],
      ['system_maintenance', 'false', 'system', '维护模式'],
    ];

    for (const [key, value, group, remark] of configs) {
      await client.query(
        `INSERT INTO configs (key, value, "group", remark, updated_at) VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (key) DO UPDATE SET "group" = EXCLUDED."group", remark = EXCLUDED.remark`,
        [key, value, group, remark],
      );
    }
    console.log(`[seed] 配置项 ${configs.length} 条`);

    // ---- 轮播图
    const banners = await client.query('SELECT COUNT(*)::int AS n FROM banners');
    if (banners.rows[0].n === 0) {
      for (let i = 0; i < 3; i += 1) {
        await client.query(
          `INSERT INTO banners (title, image, link, sort, is_active) VALUES ($1, $2, $3, $4, true)`,
          [`精选企划 ${i + 1}`, image(`banner-${i}`, 1600, 500), '/discover', 100 - i * 10],
        );
      }
      console.log('[seed] 轮播图 3 条');
    }

    // ---- 积分活动
    const activities = [
      ['每日签到', 10, 'EARN'],
      ['发布文章', 50, 'EARN'],
      ['邀请好友', 100, 'EARN'],
    ];
    for (const [name, points, type] of activities) {
      const found = await client.query('SELECT id FROM points_activities WHERE name = $1', [name]);
      if (found.rows.length === 0) {
        await client.query('INSERT INTO points_activities (name, points, type) VALUES ($1, $2, $3)', [
          name,
          points,
          type,
        ]);
      }
    }

    await client.query('COMMIT');
    console.log('\n[seed] 完成 ✅');
    console.log('  管理员：admin / admin123');
    console.log('  编辑：  editor / admin123');
    console.log('  普通：  demo / user123\n');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[seed] 失败，已回滚：', error);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main();
