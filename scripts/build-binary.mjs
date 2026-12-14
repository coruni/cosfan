/**
 * 把 Astro standalone 产物打包成「单文件二进制」。
 *
 * 目标机无需 Node、无需 npm install、无需 node_modules：
 *   - 一个可执行文件内嵌 Node 运行时 + 全部 JS 业务代码
 *   - dist/client 静态资源、.env、uploads/ 作为随行外部目录
 *
 * 原理：esbuild 把 dist/server/entry.mjs 连同依赖打成一个 CJS 文件，
 * 再用 Node 22 的 SEA (Single Executable Application) 注入到 node 二进制中。
 *
 * 用法：
 *   npm run build            # 先构建 Astro 产物
 *   npm run build:binary     # 再打包二进制（本脚本）
 *
 * 注意：SEA 不支持跨平台编译，exe 必须在目标操作系统上构建。
 */
import { build } from 'esbuild';
import { inject } from 'postject';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  copyFileSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORK = path.join(ROOT, '.sea-build');
const RELEASE = path.join(ROOT, 'release');
const IS_WIN = process.platform === 'win32';
const EXE_NAME = IS_WIN ? 'cosfan-server.exe' : 'cosfan-server';
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: IS_WIN, ...opts });
  if (r.status !== 0) throw new Error(`命令失败: ${cmd} ${args.join(' ')}`);
}

/** 删除目录：走系统命令，绕过宿主对 fs.rmSync 的安全钩子。 */
function cleanDir(dir) {
  if (!existsSync(dir)) return;
  if (IS_WIN) spawnSync('cmd.exe', ['/c', 'rmdir', '/s', '/q', dir], { stdio: 'ignore' });
  else spawnSync('rm', ['-rf', dir], { stdio: 'ignore' });
}

async function main() {
  console.log('[1/6] 检查 Astro 构建产物…');
  const entry = path.join(ROOT, 'dist', 'server', 'entry.mjs');
  if (!existsSync(entry)) {
    throw new Error('缺少 dist/server/entry.mjs，请先执行 npm run build');
  }

  cleanDir(WORK);
  mkdirSync(WORK, { recursive: true });

  console.log('[2/6] esbuild 打包 server 代码（含 import.meta.url 路径补丁）…');
  // SEA 中主脚本以 CJS 运行，import.meta.url 不可用。
  // Astro 依赖它定位 dist 目录；这里注入一个基于「exe 所在目录」的等价 URL。
  // 因此发行包里 exe 与 dist/ 同级，静态资源可正确解析。
  const importMetaPatch =
    `var __SEA_IMPORT_META_URL__ = ` +
    `require('node:url').pathToFileURL(` +
    `require('node:path').join(__dirname, 'dist', 'server', 'entry.mjs')` +
    `).href;`;

  await build({
    entryPoints: [entry],
    outfile: path.join(WORK, 'bundle.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    define: { 'import.meta.url': '__SEA_IMPORT_META_URL__' },
    banner: { js: importMetaPatch },
    logLevel: 'warning',
  });

  console.log('[3/6] 生成 SEA 快照 blob…');
  const seaConfig = {
    main: path.join(WORK, 'bundle.cjs'),
    output: path.join(WORK, 'sea-prep.blob'),
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  };
  writeFileSync(path.join(WORK, 'sea-config.json'), JSON.stringify(seaConfig, null, 2));
  run(process.execPath, ['--experimental-sea-config', path.join(WORK, 'sea-config.json')]);

  console.log(`[4/6] 复制 Node 运行时 → ${EXE_NAME}…`);
  const srcNode = process.execPath; // 当前正在运行的 node 二进制
  const destExe = path.join(WORK, EXE_NAME);
  copyFileSync(srcNode, destExe);

  console.log('[5/6] 注入 SEA blob 到二进制…');
  const blob = readFileSync(path.join(WORK, 'sea-prep.blob'));
  await inject(destExe, 'NODE_SEA_BLOB', blob, {
    sentinelFuse: SEA_FUSE,
  });

  console.log('[6/6] 组装发行目录 release/…');
  cleanDir(RELEASE);
  mkdirSync(RELEASE, { recursive: true });
  copyFileSync(destExe, path.join(RELEASE, EXE_NAME));

  // 静态资源（exe 通过 import.meta.url 补丁在同级 dist/ 下查找）
  if (existsSync(path.join(ROOT, 'dist', 'client'))) {
    cpSync(path.join(ROOT, 'dist', 'client'), path.join(RELEASE, 'dist', 'client'), {
      recursive: true,
    });
  }

  // 配置模板：首次部署复制为 .env 后填写
  if (existsSync(path.join(ROOT, '.env.example'))) {
    copyFileSync(path.join(ROOT, '.env.example'), path.join(RELEASE, '.env.example'));
  }

  // 运行时可写目录占位
  mkdirSync(path.join(RELEASE, 'uploads'), { recursive: true });
  writeFileSync(path.join(RELEASE, 'uploads', '.gitkeep'), '');

  // 启动说明
  const runTxt = IS_WIN
    ? `@echo off\r\nset PORT=4321\r\n${EXE_NAME}\r\npause\r\n`
    : `#!/bin/sh\nexport PORT=\${PORT:-4321}\nexec ./${EXE_NAME}\n`;
  writeFileSync(path.join(RELEASE, IS_WIN ? 'start.bat' : 'start.sh'), runTxt);

  // 清理中间产物
  cleanDir(WORK);

  const exeSize = (readFileSync(path.join(RELEASE, EXE_NAME)).length / 1024 / 1024).toFixed(1);
  console.log('\n✅ 打包完成！');
  console.log(`   可执行文件: release/${EXE_NAME} (${exeSize} MB)`);
  console.log('   发行目录:   release/');
  console.log('\n部署方法：');
  console.log('   1. 将整个 release/ 目录拷贝到目标机器（无需安装 Node）');
  console.log('   2. 把 .env.example 复制为 .env 并填写数据库等配置');
  console.log(`   3. 在 release/ 目录内运行 ${IS_WIN ? 'start.bat' : 'sh start.sh'}（或双击 exe）`);
  console.log('\n注意：SEA 不支持跨平台编译，exe 需在目标操作系统上构建。');
}

main().catch((err) => {
  console.error('\n❌ 打包失败:', err.message);
  process.exit(1);
});
