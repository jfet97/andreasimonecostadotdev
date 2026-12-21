import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import { satteri } from '@astrojs/markdown-satteri';
import { callouts } from './src/lib/callouts.ts';
import { mermaid } from './src/lib/mermaid.ts';
import { ocaml } from './src/lib/ocaml.ts';

export default defineConfig({
  site: 'https://andreasimonecosta.dev',
  publicDir: './static',
  trailingSlash: 'always',
  integrations: [mdx()],
  devToolbar: { enabled: false },
  markdown: {
    processor: satteri({ features: { smartPunctuation: false }, hastPlugins: [callouts, mermaid] }),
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
    '/posts/lessons-from-picos-helping-in-a-lock-free-waiter-queue-part-1': '/posts/lessons-from-picos-helping-in-a-lock-free-waiter-queue/',
  },
});
