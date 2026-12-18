import { getCollection, type CollectionEntry } from 'astro:content';
import { languages, localPath, type Language } from './site';

export type Post = CollectionEntry<'posts'>;
export type InfoPage = CollectionEntry<'pages'>;
export const taxonomies = ['series', 'categories', 'tags'] as const;
export type Taxonomy = (typeof taxonomies)[number];
export type Term = { label: string; slug: string; posts: Post[] };

export const isPublished = (post: Post) => !post.data.draft && post.data.published;

export async function getPosts(includeDrafts = false) {
  return (await getCollection('posts', (post) => includeDrafts || isPublished(post)))
    .sort((a, b) => b.data.date.getTime() - a.data.date.getTime() || a.id.localeCompare(b.id));
}

export const postPath = (post: Post) => localPath(post.data.lang, `/posts/${encodeURIComponent(post.data.slug)}/`);
// the image that links to a page show: an article's own image, or a card with its title
export const shareImage = (post: Post) =>
  post.data.featuredImage ?? `/${post.data.lang}/social/posts/${encodeURIComponent(post.data.slug)}.png`;
export const termSlug = (label: string) => label.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-');
export const termPath = (lang: Language, taxonomy: Taxonomy, slug: string) =>
  localPath(lang, `/${taxonomy}/${encodeURIComponent(slug)}/`);

export function termsFor(posts: Post[], taxonomy: Taxonomy): Term[] {
  const terms = new Map<string, Term>();
  for (const post of posts) {
    for (const label of post.data[taxonomy]) {
      const slug = termSlug(label);
      if (!slug) continue;
      if (!terms.has(slug)) terms.set(slug, { label, slug, posts: [] });
      const term = terms.get(slug)!;
      if (!term.posts.includes(post)) term.posts.push(post);
    }
  }
  return [...terms.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function readMinutes(post: Post) {
  const words = post.body?.match(/\S+/g)?.length ?? 0;
  return Math.max(1, Math.ceil(words / 220));
}

export type Page =
  | { kind: 'home' | 'archive'; lang: Language; posts: Post[]; alternate: string }
  | { kind: 'terms'; lang: Language; taxonomy: Taxonomy; terms: Term[]; alternate: string }
  | { kind: 'term'; lang: Language; taxonomy: Taxonomy; term: Term; alternate?: string }
  | { kind: 'article'; lang: Language; post: Post; related: Post[]; alternate?: string }
  | { kind: 'info'; lang: Language; entry: InfoPage; alternate: string };

export async function sitePages(includeDrafts = false) {
  const [posts, infoPages] = await Promise.all([getPosts(includeDrafts), getCollection('pages')]);
  const pages = new Map<string, Page>();
  const add = (path: string, page: Page) => {
    if (pages.has(path)) throw new Error(`Duplicate page URL ${path}`);
    pages.set(path, page);
  };

  for (const lang of languages) {
    const other = lang === 'en' ? 'it' : 'en';
    const localized = posts.filter((post) => post.data.lang === lang);
    const published = localized.filter(isPublished);
    const otherPublished = posts.filter((post) => post.data.lang === other && isPublished(post));
    add(localPath(lang), { kind: 'home', lang, posts: localized, alternate: localPath(other) });
    add(localPath(lang, '/posts/'), { kind: 'archive', lang, posts: localized, alternate: localPath(other, '/posts/') });

    for (const taxonomy of taxonomies) {
      const terms = termsFor(published, taxonomy);
      const otherTerms = termsFor(otherPublished, taxonomy);
      add(localPath(lang, `/${taxonomy}/`), {
        kind: 'terms', lang, taxonomy, terms, alternate: localPath(other, `/${taxonomy}/`),
      });
      for (const term of terms) {
        const alternate = otherTerms.some(({ slug }) => slug === term.slug) ? termPath(other, taxonomy, term.slug) : undefined;
        add(termPath(lang, taxonomy, term.slug), { kind: 'term', lang, taxonomy, term, alternate });
      }
    }

    for (const post of localized) {
      const translation = post.data.translation && posts.find((candidate) =>
        candidate.data.lang === other && candidate.data.translation === post.data.translation);
      const related = post.data.series.length ? published.filter((candidate) =>
        candidate.id !== post.id && candidate.data.series.some((series) => post.data.series.includes(series))) : [];
      add(postPath(post), { kind: 'article', lang, post, related, alternate: translation ? postPath(translation) : undefined });
    }

    for (const entry of infoPages.filter((entry) => entry.data.lang === lang)) {
      const path = `/${entry.data.slug}/`;
      add(localPath(lang, path), { kind: 'info', lang, entry, alternate: localPath(other, path) });
    }
  }

  return pages;
}
