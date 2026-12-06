/* 零依赖静态站点构建：把需要发布的文件复制到 dist/ */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

for (const f of ['index.html', 'styles.css', 'prompt.txt']) {
  const src = path.join(root, f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dist, f));
}
fs.cpSync(path.join(root, 'src-web'), path.join(dist, 'src-web'), { recursive: true });
if (fs.existsSync(path.join(root, 'fonts'))) {
  fs.cpSync(path.join(root, 'fonts'), path.join(dist, 'fonts'), { recursive: true });
}

console.log('✓ dist 构建完成（纯静态站点，零依赖）');
