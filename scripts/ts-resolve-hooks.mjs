/** resolve 钩子：相对导入缺扩展名且目标是 .ts 时自动补上；同时支持 @/ 别名 → src/ */
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const SRC = path.resolve(process.cwd(), 'src');

export async function resolve(specifier, context, nextResolve) {
  // @/xxx → src/xxx（依次尝试带 .ts / /index.ts）
  if (specifier.startsWith('@/')) {
    const rel = specifier.slice(2);
    const candidates = [
      path.join(SRC, `${rel}.ts`),
      path.join(SRC, `${rel}.tsx`),
      path.join(SRC, rel, 'index.ts'),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return nextResolve(pathToFileURL(c).href, context);
    }
  }

  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z]+$/i.test(specifier)) {
    try {
      const base = new URL(specifier, context.parentURL);
      const tsUrl = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(tsUrl)) && !existsSync(fileURLToPath(base))) {
        return nextResolve(tsUrl.href, context);
      }
    } catch {
      /* 落回默认解析 */
    }
  }
  return nextResolve(specifier, context);
}
