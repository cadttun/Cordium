// 列出两包的 *.test.mjs 交给 `node --test`，不依赖 shell 展开 glob。
// Windows 的 cmd 不展开 `*.test.mjs`，直接写在 npm script 里会在 Windows 上找不到文件；自己列文件也不依赖 `node --test` 的 glob 支持。
// 额外参数原样转给 node（如 `--experimental-test-coverage`）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 规范化真实路径（Windows 上统一盘符大小写），避免 Node ESM 对同一文件加载两份模块。
const ROOT = fs.realpathSync.native(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const packagesDir = path.join(ROOT, 'packages');
const files = [];

/** 递归收集目录下的 *.test.mjs（只走目录，不进 fixtures 之外的子目录也无所谓——按后缀判定即可） */
function collect(dir, rel) {
  for (const ent of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const r = `${rel}/${ent.name}`;
    if (ent.isDirectory()) collect(`${dir}/${ent.name}`, r);
    else if (ent.name.endsWith('.test.mjs')) files.push(r);
  }
}

for (const pkg of fs.readdirSync(packagesDir).sort()) {
  const dir = path.join('packages', pkg, 'test');
  if (!fs.existsSync(path.join(ROOT, dir))) continue;
  collect(dir, dir);
}
if (files.length === 0) {
  console.error('run-tests: no *.test.mjs found under packages/*/test');
  process.exit(1);
}
// `--hook` 由 git pre-push 调用：丢弃 git 追加的 `<remote> <url>` 位置参数。
// 普通调用仅透传以 `-` 开头的 flag（及其值），忽略意外混入的杂散位置参数。
const rawArgs = process.argv.slice(2);
const extraArgs = [];
if (rawArgs[0] !== '--hook') {
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (!arg.startsWith('-')) continue;
    extraArgs.push(arg);
    if (!arg.includes('=') && rawArgs[i + 1] && !rawArgs[i + 1].startsWith('-')) {
      extraArgs.push(rawArgs[i + 1]);
      i += 1;
    }
  }
}
const result = spawnSync(process.execPath, ['--test', ...extraArgs, ...files], { cwd: ROOT, stdio: 'inherit' });
process.exit(result.status ?? 1);
