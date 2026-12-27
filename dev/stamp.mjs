// 올리기 전에 한 번 돌린다:  npm run stamp
//
// GitHub Pages는 파일을 10분쯤 브라우저에 기억시킨다. 그래서 고쳐 올린 직후에는
// 새 index.html에 예전 style.css나 예전 kmap.js가 섞여, 모양이 깨지거나 없는 함수를 불러 멈출 수 있다.
// 파일 내용에서 뽑은 짧은 값을 주소 뒤에 붙여 두면(style.css?v=1a2b3c4d) 내용이 바뀐 파일만 주소가 달라져
// 새 화면은 반드시 새 파일을 받는다. 바뀌지 않은 파일은 주소가 그대로라 계속 기억된 것을 쓴다.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
// 줄 끝 문자(CRLF/LF)가 달라도 같은 값이 나오게 맞춘 뒤 뽑는다
const stamp = (file) =>
  createHash('sha1')
    .update(readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n'))
    .digest('hex')
    .slice(0, 8);

// app.js가 가져오는 다른 모듈은 index.html의 importmap에서 주소를 바꿔 준다
const modules = readdirSync(join(root, 'js'))
  .filter((name) => name.endsWith('.js') && name !== 'app.js')
  .sort();
const importmap = {
  imports: Object.fromEntries(modules.map((name) => [`./js/${name}`, `./js/${name}?v=${stamp(`js/${name}`)}`])),
};

const file = join(root, 'index.html');
const before = readFileSync(file, 'utf8');
const mustChange = (text, pattern, replacement) => {
  if (!pattern.test(text)) throw new Error(`index.html에서 바꿀 자리를 찾지 못했습니다: ${pattern}`);
  return text.replace(pattern, replacement);
};
let after = before;
after = mustChange(after, /href="css\/style\.css(\?v=\w+)?"/, `href="css/style.css?v=${stamp('css/style.css')}"`);
after = mustChange(after, /src="js\/app\.js(\?v=\w+)?"/, `src="js/app.js?v=${stamp('js/app.js')}"`);
after = mustChange(
  after,
  /<script type="importmap">[\s\S]*?<\/script>/,
  `<script type="importmap">\n      ${JSON.stringify(importmap, null, 2).replace(/\n/g, '\n      ')}\n    </script>`
);

if (after === before) console.log('바뀐 파일이 없습니다.');
else {
  writeFileSync(file, after);
  console.log('index.html의 파일 주소를 새로 찍었습니다.');
}
