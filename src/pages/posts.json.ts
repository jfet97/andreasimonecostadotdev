import type { APIRoute } from 'astro';
import { getPosts, postPath } from '../lib/content';

/*
 * The published articles in both languages, for the editor's list: the same facts the pages and feeds show.
 * The source is the collection entry's ID, which is its file name in content/posts.
 */
export const GET: APIRoute = async () => {
  const posts = (await getPosts()).map((post) => ({
    title: post.data.title,
    date: post.data.date.toISOString().slice(0, 10),
    lang: post.data.lang,
    path: postPath(post),
    source: post.id,
  }));
  return new Response(JSON.stringify({ posts }), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
};
