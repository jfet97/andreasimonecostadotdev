import type { APIRoute, GetStaticPaths } from 'astro';
import { cardResponse } from '../../../lib/card';
import { author, copy, languages, type Language } from '../../../lib/site';

// the share card of the pages that are not articles
export const getStaticPaths = (() => languages.map((lang) => ({ params: { lang }, props: { lang } }))) satisfies GetStaticPaths;
export const GET: APIRoute<{ lang: Language }> = ({ site, props: { lang } }) =>
  cardResponse({ lang, title: author, text: copy[lang].introduction, footer: site!.hostname });
