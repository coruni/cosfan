import 'dotenv/config';
import { defineConfig } from 'prisma/config';

/**
 * Prisma 7 配置入口。
 * DATABASE_URL 缺失时不影响 prisma generate，仅影响 migrate/introspect。
 */
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url:
      process.env.DATABASE_URL ??
      'postgresql://postgres:postgres@localhost:5432/cosfan',
  },
});
