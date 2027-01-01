import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = path.resolve(HERE, '../fonts');

function fontCss() {
  const specs = [
    ['Archivo', 'archivo-normal-400_800-latin.woff2', '400 800'],
    ['Source Sans 3', 'source-sans-3-normal-400_700-latin.woff2', '400 700'],
    ['Chakra Petch', 'chakra-petch-normal-700-latin.woff2', '700'],
  ];
  let css = '';
  for (const [family, file, weight] of specs) {
    const p = path.join(FONTS_DIR, file);
    if (!fs.existsSync(p)) continue;
    const b64 = fs.readFileSync(p).toString('base64');
    css += `@font-face{font-family:"${family}";src:url(data:font/woff2;base64,${b64}) format("woff2");font-weight:${weight};font-display:swap}`;
  }
  return css;
}

function fileToDataUri(filePath) {
  const ext = path.extname(filePath).toLowerCase().slice(1);
  const mime =
    ext === 'png' ? 'image/png'
      : ext === 'webp' ? 'image/webp'
        : ext === 'svg' ? 'image/svg+xml'
          : 'image/jpeg';
  const b64 = fs.readFileSync(filePath).toString('base64');
  return `data:${mime};base64,${b64}`;
}

export async function buildLivePage({
  roomPath,
  pricesPath,
  modelPath,
  outPath,
  to = [],
  stillPath = '',
  post = false,
}) {
  const absRoom = path.resolve(roomPath);
  const absModel = path.resolve(modelPath);
  const absMaterials = path.resolve(HERE, 'materials.json');
  const absOut = path.resolve(outPath);

  let prices = {};
  if (pricesPath && fs.existsSync(pricesPath)) {
    prices = JSON.parse(fs.readFileSync(pricesPath, 'utf8'));
  }
  const stillDataUri = stillPath && fs.existsSync(stillPath) ? fileToDataUri(stillPath) : '';

  const virtualPlugin = {
    name: 'live-virtual',
    setup(build) {
      build.onResolve({ filter: /^@live\/(room|model|materials|config)$/ }, (args) => {
        if (args.path === '@live/room') return { path: absRoom };
        if (args.path === '@live/model') return { path: absModel };
        if (args.path === '@live/materials') return { path: absMaterials };
        return { path: args.path, namespace: 'live-config' };
      });
      build.onLoad({ filter: /.*/, namespace: 'live-config' }, () => ({
        contents: `
          export const prices = ${JSON.stringify(prices)};
          export const toRecipients = ${JSON.stringify(to)};
          export const postEnabled = ${JSON.stringify(Boolean(post))};
          export const stillDataUri = ${JSON.stringify(stillDataUri)};
        `,
        loader: 'js',
      }));
    },
  };

  const jsResult = await esbuild.build({
    entryPoints: [path.resolve(HERE, 'app.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    write: false,
    plugins: [virtualPlugin],
  });

  const rawJs = jsResult.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  const rawCss = fontCss() + fs.readFileSync(path.resolve(HERE, 'app.css'), 'utf8');
  const minCss = (await esbuild.transform(rawCss, { loader: 'css', minify: true })).code;
  const tpl = fs.readFileSync(path.resolve(HERE, 'index.html'), 'utf8');

  const html = tpl
    .replace('/*__INLINE_CSS__*/', () => minCss)
    .replace('/*__INLINE_JS__*/', () => rawJs);

  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, html, 'utf8');
  return { outPath: absOut, bytes: Buffer.byteLength(html, 'utf8') };
}

function parseArgs(argv) {
  const opts = {
    room: '',
    prices: '',
    model: '',
    out: '',
    to: [],
    still: '',
    post: false,
    jobDir: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--room') opts.room = argv[++i] || '';
    else if (a === '--prices') opts.prices = argv[++i] || '';
    else if (a === '--model') opts.model = argv[++i] || '';
    else if (a === '--out') opts.out = argv[++i] || '';
    else if (a === '--to') opts.to = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--still') opts.still = argv[++i] || '';
    else if (a === '--post') opts.post = true;
    else if (!a.startsWith('-')) opts.jobDir = a;
  }

  const jobDir = opts.jobDir ? path.resolve(opts.jobDir) : '';
  const roomPath = opts.room || (jobDir ? path.join(jobDir, 'room.mjs') : path.resolve(HERE, 'example/room.mjs'));
  const roomDir = path.dirname(path.resolve(roomPath));
  const pricesPath = opts.prices || path.join(roomDir, 'prices.json');
  const modelPath = opts.model || path.resolve(HERE, 'model.js');
  const outPath = opts.out || path.join(jobDir || roomDir, 'site', 'index.html');

  return { roomPath, pricesPath, modelPath, outPath, to: opts.to, stillPath: opts.still, post: opts.post };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const cfg = parseArgs(process.argv.slice(2));
  const res = await buildLivePage(cfg);
  const mb = (res.bytes / 1e6).toFixed(2);
  console.log(`Wrote ${res.outPath} (${mb} MB)`);
}
