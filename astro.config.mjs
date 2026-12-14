import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import { satteri } from '@astrojs/markdown-satteri';

export default defineConfig({
  site: 'https://andreasimonecosta.dev',
  publicDir: './static',
  trailingSlash: 'always',
  integrations: [mdx()],
  devToolbar: { enabled: false },
  markdown: {
    processor: satteri({ features: { smartPunctuation: false } }),
    shikiConfig: {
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
