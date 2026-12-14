import { languages, localPath, opposite, type Language } from './site';
import { sitePages } from './content';

const namespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const xhtml = 'http://www.w3.org/1999/xhtml';
const head = '<?xml version="1.0" encoding="UTF-8"?>';
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const absolute = (path: string, site: URL) => xml(new URL(path, site).href);
const response = (body: string) => new Response(head + body, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });

export function sitemapIndex(site: URL) {
  const entries = languages.map((lang) => `<sitemap><loc>${absolute(`/${lang}/sitemap.xml`, site)}</loc></sitemap>`);
  return response(`<sitemapindex xmlns="${namespace}">${entries.join('')}</sitemapindex>`);
}

export async function localizedSitemap(site: URL, lang: Language) {
  const pages = await sitePages();
  const lastHome = [...pages.values()].find((page) => page.kind === 'home' && page.lang === lang);
  const latest = lastHome?.kind === 'home' ? lastHome.posts[0]?.data.date : undefined;
  const entries = [...pages].flatMap(([path, page]) => {
    if (page.lang !== lang) return [];
    const date = page.kind === 'article' ? page.post.data.date : path === localPath(lang) ? latest : undefined;
    const links = page.alternate ? `<xhtml:link rel="alternate" hreflang="${lang}" href="${absolute(path, site)}"/><xhtml:link rel="alternate" hreflang="${opposite(lang)}" href="${absolute(page.alternate, site)}"/>` : '';
    const lastmod = date ? `<lastmod>${date.toISOString().slice(0, 10)}</lastmod>` : '';
    return `<url><loc>${absolute(path, site)}</loc>${lastmod}${links}</url>`;
  });
  return response(`<urlset xmlns="${namespace}" xmlns:xhtml="${xhtml}">${entries.join('')}</urlset>`);
}
