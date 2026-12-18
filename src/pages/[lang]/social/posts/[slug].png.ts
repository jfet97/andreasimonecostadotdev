import type { APIRoute, GetStaticPaths } from 'astro';
import { cardResponse } from '../../../../lib/card';
import { getPosts, type Post } from '../../../../lib/content';
import { author } from '../../../../lib/site';

// the share card of each article without an image of its own
export const getStaticPaths = (async () => (await getPosts(import.meta.env.DEV))
  .filter((post) => !post.data.featuredImage)
  .map((post) => ({ params: { lang: post.data.lang, slug: post.data.slug }, props: { post } }))) satisfies GetStaticPaths;

export const GET: APIRoute<{ post: Post }> = ({ site, props: { post: { data } } }) =>
  cardResponse({
    lang: data.lang, kicker: data.series[0], title: data.title, text: data.description, footer: `${author} · ${site!.hostname}`,
  });
