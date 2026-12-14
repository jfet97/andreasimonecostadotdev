import type { APIRoute, GetStaticPaths } from 'astro';
import rss from '@astrojs/rss';
import { postPath, sitePages, type Post } from '../../lib/content';
import { author, copy, type Language } from '../../lib/site';

type Feed = { posts: Post[]; lang: Language; title: string };

export const getStaticPaths = (async () => [...await sitePages()].flatMap(([path, page]) => {
  const params = { scope: path === '/' ? undefined : decodeURIComponent(path.slice(1, -1)) };
  const { lang } = page;
  if (page.kind === 'home' || page.kind === 'archive') return [{ params, props: { posts: page.posts, lang, title: copy[lang].writing } }];
  if (page.kind === 'term') return [{ params, props: { posts: page.term.posts, lang, title: page.term.label } }];
  if (page.kind === 'terms') {
    const posts = [...new Set(page.terms.flatMap((term) => term.posts))].sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
    return [{ params, props: { posts, lang, title: copy[lang][page.taxonomy] } }];
  }
  return [];
})) satisfies GetStaticPaths;

export const GET: APIRoute<Feed> = ({ props, site }) => rss({
  title: `${author} | ${props.title}`,
  description: copy[props.lang].introduction,
  site: site!,
  customData: `<language>${props.lang}</language>`,
  trailingSlash: true,
  items: props.posts.map((post) => ({
    title: post.data.title,
    description: post.data.description ?? '',
    link: postPath(post),
    pubDate: post.data.date,
  })),
});
