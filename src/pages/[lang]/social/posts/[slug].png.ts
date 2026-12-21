import type { APIRoute, GetStaticPaths } from 'astro';
import { cardResponse } from '../../../../lib/card';
import { getPosts, type Post } from '../../../../lib/content';
import { author } from '../../../../lib/site';

/*
 * Earlier slugs whose card posts elsewhere still show. An image does not follow the page redirects in
 * astro.config.mjs, so the card is also built at its old address.
 */
const formerSlugs: Record<string, string[]> = {
  'lessons-from-picos-helping-in-a-lock-free-waiter-queue': ['lessons-from-picos-helping-in-a-lock-free-waiter-queue-part-1'],
};

// the share card of each article without an image of its own
export const getStaticPaths = (async () => (await getPosts(import.meta.env.DEV))
  .filter((post) => !post.data.featuredImage)
  .flatMap((post) => [post.data.slug, ...formerSlugs[post.data.slug] ?? []]
    .map((slug) => ({ params: { lang: post.data.lang, slug }, props: { post } })))) satisfies GetStaticPaths;

export const GET: APIRoute<{ post: Post }> = ({ site, props: { post: { data } } }) =>
  cardResponse({
    lang: data.lang, kicker: data.series[0], title: data.title, text: data.description, footer: `${author} · ${site!.hostname}`,
  });
