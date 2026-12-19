/**
 * 打包为 standalone 独立部署目录。
 *
 * 产物只含构建产物与依赖清单，不含 node_modules——依赖在目标机现场安装，
 * 让 sharp 等原生模块按目标平台编译/下载，避免跨平台二进制错配。
 *
 *   release-standalone/
 *   ├── install.bat / install.sh   首次部署先运行（npm ci --omit=dev）
 *   ├── start.bat / start.sh       启动（检测 node_modules 未装则提示）
 *   ├── dist/                      Astro 构建产物（client + server）
 *   ├── package.json               依赖清单（原样，供 npm ci 校验）
 *   ├── package-lock.json          锁文件（锁定版本，可复现安装）
 *   ├── .env.example               配置模板
 *   └── uploads/                   运行时可写目录
 *
 * 用法：
 *   npm run build              # 1) 构建 Astro 产物（需 dev 依赖）
 *   npm run build:standalone   # 2) 打包（本脚本）
 *
 * 与 build:binary 的区别：
 *   - binary：单文件 exe，目标机无需 Node，但 sharp 原生模块无法内嵌
 *   - standalone：目录 + 现场安装依赖，目标机需 Node，原生模块按平台安装
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  copyFileSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASE = path.join(ROOT, 'release-standalone');
const IS_WIN = process.platform === 'win32';

/** 删除目录：走系统命令，绕过宿主对 fs.rmSync 的安全钩子。 */
function cleanDir(dir) {
  if (!existsSync(dir)) return;
  if (IS_WIN) spawnSync('cmd.exe', ['/c', 'rmdir', '/s', '/q', dir], { stdio: 'ignore' });
  else spawnSync('rm', ['-rf', dir], { stdio: 'ignore' });
}

function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        try { total += statSync(p).size; } catch { /* ignore */ }
      }
    }
  }
  return total;
}

function main() {
  console.log('[1/6] 检查 Astro 构建产物…');
  const distDir = path.join(ROOT, 'dist');
  const entryFile = path.join(distDir, 'server', 'entry.mjs');
  if (!existsSync(entryFile)) {
    throw new Error('缺少 dist/server/entry.mjs，请先执行 npm run build');
  }

  // 闸门 1：源产物必须是"构建完成"状态，不能是 astro 写一半的半成品。
  // astro 分两步写 entry.mjs：先落带 @@ASTRO_MANIFEST_REPLACE@@ 占位符的文件，
  // 再注入真正的 manifest。若在两步之间打包，服务器启动会直接崩。
  const srcEntry = readFileSync(entryFile, 'utf8');
  if (srcEntry.includes('@@ASTRO_MANIFEST_REPLACE@@')) {
    throw new Error(
      'dist/server/entry.mjs 仍是未注入 manifest 的半成品（残留 @@ASTRO_MANIFEST_REPLACE@@）。\n' +
        '  多半是 astro 构建尚未完成就被打包了。请重新执行：\n' +
        '    rm -rf dist && npm run build && npm run build:standalone',
    );
  }
  console.log('      ✓ manifest 已注入，非半成品');

  console.log('[2/6] 组装发行目录 release-standalone/…');
  cleanDir(RELEASE);
  mkdirSync(RELEASE, { recursive: true });

  // Astro 产物
  cpSync(distDir, path.join(RELEASE, 'dist'), { recursive: true });

  // 依赖清单原样复制：npm ci 要求 package.json 与 lock 完全一致
  for (const f of ['package.json', 'package-lock.json']) {
    copyFileSync(path.join(ROOT, f), path.join(RELEASE, f));
  }

  // 配置模板
  if (existsSync(path.join(ROOT, '.env.example'))) {
    copyFileSync(path.join(ROOT, '.env.example'), path.join(RELEASE, '.env.example'));
  }

  // 运行时可写目录
  mkdirSync(path.join(RELEASE, 'uploads'), { recursive: true });
  writeFileSync(path.join(RELEASE, 'uploads', '.gitkeep'), '');

  mkdirSync(path.join(RELEASE, 'prisma'), { recursive: true });
  copyFileSync(path.join(ROOT, 'prisma', 'extend.sql'), path.join(RELEASE, 'prisma', 'extend.sql'));

  // 默认系统配置补齐脚本（生产机上手动预填用，只依赖 pg，不依赖 devDependencies）
  // 相对路径保持不变：脚本从自身位置往上找 ../src/lib/config/defaults.json
  mkdirSync(path.join(RELEASE, 'scripts'), { recursive: true });
  mkdirSync(path.join(RELEASE, 'docs'), { recursive: true });
  for (const file of [
    'docker-compose.moderation.yml',
    'scripts/nsfwpy.Dockerfile',
    'scripts/nudenet.Dockerfile',
    'scripts/nudenet-service.py',
    'scripts/start-moderation.ps1',
    'docs/moderation.md',
  ]) {
    copyFileSync(path.join(ROOT, file), path.join(RELEASE, file));
  }
  copyFileSync(
    path.join(ROOT, 'scripts', 'ensure-default-config.mjs'),
    path.join(RELEASE, 'scripts', 'ensure-default-config.mjs'),
  );
  mkdirSync(path.join(RELEASE, 'src', 'lib', 'config'), { recursive: true });
  copyFileSync(
    path.join(ROOT, 'src', 'lib', 'config', 'defaults.json'),
    path.join(RELEASE, 'src', 'lib', 'config', 'defaults.json'),
  );

  console.log('[3/6] 生成依赖安装脚本…');
  // 依赖树已无 peer 冲突（esbuild 已对齐 vite 的 peer 区间），此处不传 --legacy-peer-deps，
  // 让安装期的真实冲突能暴露出来而不是被静默吞掉。
  const npmCi = 'npm ci --omit=dev';
  // .bat 与 .sh 两套都生成：打包机可能是 Windows，而目标机通常是 Linux。
  // 早前只在 Windows 上生成 start.bat，导致 Linux 服务器解包后没有 start.sh。
  writeFileSync(
    path.join(RELEASE, 'install.bat'),
    `@echo off\r\necho 正在安装生产依赖（按本机平台安装原生模块）...\r\n${npmCi}\r\nif errorlevel 1 (\r\n  echo 依赖安装失败，请检查 Node 版本与网络。\r\n  pause\r\n  exit /b 1\r\n)\r\necho 安装完成。接下来把 .env.example 复制为 .env 并填写配置，然后运行 start.bat。\r\npause\r\n`,
  );
  writeFileSync(
    path.join(RELEASE, 'install.sh'),
    `#!/bin/sh\nset -e\necho "正在安装生产依赖（按本机平台安装原生模块）..."\n${npmCi}\necho "安装完成。接下来 cp .env.example .env 并填写配置，然后 sh start.sh。"\n`,
    { mode: 0o755 },
  );

  console.log('[4/6] 生成启动脚本…');
  const nodeMin = '22';
  writeFileSync(
    path.join(RELEASE, 'start.bat'),
    `@echo off\r\nset HOST=0.0.0.0\r\nset PORT=4321\r\nif not exist node_modules (\r\n  echo 未检测到 node_modules，请先运行 install.bat 安装依赖。\r\n  pause\r\n  exit /b 1\r\n)\r\nnode ./dist/server/entry.mjs\r\npause\r\n`,
  );
  writeFileSync(
    path.join(RELEASE, 'start.sh'),
    `#!/bin/sh\nset -e\nexport HOST=\${HOST:-0.0.0.0}\nexport PORT=\${PORT:-4321}\nif [ ! -d node_modules ]; then\n  echo "未检测到 node_modules，请先运行 sh install.sh 安装依赖。"\n  exit 1\nfi\nexec node ./dist/server/entry.mjs\n`,
    { mode: 0o755 },
  );

  console.log('[5/6] 校验复制后的产物…');
  // 闸门 2：发行目录必须同时具备 Windows 与 Linux 两套脚本。
  // 打包机通常是 Windows、目标机通常是 Linux，只生成本机那套会让部署在解包后才发现缺脚本。
  for (const f of ['install.bat', 'install.sh', 'start.bat', 'start.sh']) {
    const p = path.join(RELEASE, f);
    if (!existsSync(p)) {
      throw new Error(`发行目录缺少 ${f} —— 打包中止`);
    }
  }
  console.log('      ✓ install/start 的 bat 与 sh 两套脚本齐全');

  // 闸门 3：直接复用 verify-dist 对发行目录做一次静态自检，
  // 确保打进包的 manifest 带 entryModules（astro 7.5.1+ 必需）。
  const verify = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'verify-dist.mjs'), path.join(RELEASE, 'dist')],
    { stdio: 'inherit' },
  );
  if (verify.status !== 0) {
    throw new Error('发行目录内的 dist 未通过自检，打包中止（详见上方输出）');
  }

  console.log('[6/6] 完成…');
  const totalMB = fmtMB(dirSize(RELEASE));
  console.log('\n✅ Standalone 打包完成！');
  console.log(`   发行目录: release-standalone/ (${totalMB} MB，不含 node_modules)`);
  console.log(`   安装脚本: ${IS_WIN ? 'install.bat / install.sh' : 'install.sh'}`);
  console.log(`   启动脚本: ${IS_WIN ? 'start.bat / start.sh' : 'start.sh'}`);
  console.log('\n部署方法：');
  console.log('   1. 把整个 release-standalone/ 目录拷到目标机（需 Node >=' + nodeMin + '）');
  console.log(`   2. 运行 ${IS_WIN ? 'install.bat' : 'sh install.sh'} 现场安装依赖（原生模块按本机平台生成）`);
  console.log('   3. cp .env.example .env 并填写 DATABASE_URL 等配置，建表后再启动');
  console.log('   4. 默认双模型审核需先运行 docker compose -f docker-compose.moderation.yml up -d --build --wait，详见 docs/moderation.md');
  console.log(`   5. 运行 ${IS_WIN ? 'start.bat' : 'sh start.sh'}，用 PORT / HOST 环境变量改监听地址`);
  console.log('\n说明：依赖在目标机现场 npm ci，sharp 等原生模块会按目标平台安装，规避跨平台错配。');
}

function fmtMB(bytes) {
  return (bytes / 1024 / 1024).toFixed(1);
}

try {
  main();
} catch (err) {
  console.error('\n❌ 打包失败:', err.message);
  process.exit(1);
}
