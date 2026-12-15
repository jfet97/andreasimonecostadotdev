import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import { satteri } from '@astrojs/markdown-satteri';
import ocamlLanguages from '@shikijs/langs/ocaml';
import { mermaid } from './src/lib/mermaid.ts';

/*
 * Shiki 4.6.1 treats attributes as comments. Enter the binding before
 * [@...] can consume the position after let, then let the binding's own
 * attribute rule match before its end pattern stops at the opening bracket.
 */
const [ocaml] = structuredClone(ocamlLanguages);
const { declTerm, bindTerm } = ocaml.repository;
declTerm.patterns = [{ include: '#bindTerm' }, { include: '#comment' }, { include: '#pragma' }];
bindTerm.patterns[0].patterns[0].applyEndPatternLast = true;

export default defineConfig({
  site: 'https://andreasimonecosta.dev',
  publicDir: './static',
  trailingSlash: 'always',
  integrations: [mdx()],
  devToolbar: { enabled: false },
  markdown: {
    processor: satteri({ features: { smartPunctuation: false }, hastPlugins: [mermaid] }),
    syntaxHighlight: { type: 'shiki', excludeLangs: ['math', 'mermaid'] },
    shikiConfig: {
      langs: [ocaml],
      themes: { light: 'github-light', dark: 'github-dark' },
      defaultColor: false,
    },
  },
  redirects: {
    '/en': '/',
    '/myself': '/about-me/',
    '/learning': '/courses/',
    '/it/myself': '/it/about-me/',
    '/it/learning': '/it/courses/',
  },
});
