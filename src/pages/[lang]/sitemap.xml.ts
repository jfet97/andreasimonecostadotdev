import type { APIRoute, GetStaticPaths } from 'astro';
import { localizedSitemap } from '../../lib/sitemap';
import { languages, type Language } from '../../lib/site';

export const getStaticPaths = (() => languages.map((lang) => ({ params: { lang }, props: { lang } }))) satisfies GetStaticPaths;
export const GET: APIRoute<{ lang: Language }> = ({ site, props }) => localizedSitemap(site!, props.lang);
