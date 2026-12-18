import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';

let source = await readFile(new URL('./worker/template.txt', import.meta.url), 'utf8');
const billEngine = await readFile(new URL('./worker/bill-engine.js', import.meta.url), 'utf8');
source = source.replace("import {mutateBill,amount} from './bill-engine.js';", billEngine.replaceAll('export ', ''));

for (const [key, file] of [['PAGE', 'index.html'], ['JS', 'app.js'], ['CSS', 'style.css']]) {
  const value = JSON.stringify(await readFile(new URL(`./${file}`, import.meta.url), 'utf8'));
  source = source.replace(`__${key}__`, () => value);
}

await writeFile(new URL('./worker/index.js', import.meta.url), source);
await mkdir(new URL('./public/', import.meta.url), { recursive: true });
for (const file of ['index.html', 'app.js', 'style.css']) {
  await copyFile(new URL(`./${file}`, import.meta.url), new URL(`./public/${file}`, import.meta.url));
}
