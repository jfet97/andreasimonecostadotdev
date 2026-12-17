import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'astro';
import site from '../../astro.config.mjs';

// renders the draft in EDITOR_PREVIEW_INPUT/post.md with the site's own article page
const { EDITOR_PREVIEW_INPUT: input, EDITOR_PREVIEW_OUTPUT: outDir, EDITOR_PREVIEW_CACHE: cacheDir } = process.env;
if (!input || !outDir || !cacheDir) throw new Error('Set EDITOR_PREVIEW_INPUT, EDITOR_PREVIEW_OUTPUT and EDITOR_PREVIEW_CACHE.');
// diagrams that did not change since the last preview; the editor empties this folder when it starts
process.env.MERMAID_CACHE_DIR = join(cacheDir, 'mermaid');

await build({
  configFile: false,
  root: fileURLToPath(new URL('.', import.meta.url)),
  outDir,
  cacheDir,
  site: site.site,
  trailingSlash: site.trailingSlash,
  markdown: site.markdown,
  build: { assetsPrefix: '/editor/preview' },
  devToolbar: { enabled: false },
  logLevel: 'error',
});
