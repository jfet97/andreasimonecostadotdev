import assert from 'node:assert/strict';

const origin = new URL(process.argv[2]);
const canonicalOrigin = 'https://andreasimonecosta.dev';
const draft = '/posts/ocaml-snippet-preview/';
const comments = process.env.PUBLIC_COMMENTS_PROVIDER || 'utterances';

async function get(path, status = 200) {
  const response = await fetch(new URL(path, origin), {
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, status, `${path} should return HTTP ${status}`);
  return response;
}

assert.equal((await (await get('/healthz')).text()).trim(), 'ok');

const home = await (await get('/')).text();
const portrait = home.match(/\bsrc=["']?(\/_astro\/[^\s"'<>]+\.webp)(?=[\s"'>])/);
assert.ok(portrait, 'the homepage should use an optimized image');
const image = await get(portrait[1]);
assert.equal(image.headers.get('content-type'), 'image/webp');
assert.match(image.headers.get('cache-control') ?? '', /max-age=31536000/, 'built assets should stay in the browser cache');
await image.body?.cancel();

const editions = [
  {
    lang: 'en', home: '/', archive: '/posts/', feed: '/index.xml', sitemap: '/en/sitemap.xml', privacy: '/privacy/',
    article: '/posts/what-the-heck-is-a-homomorphic-mapped-type/', source: 'What the heck is a homomorphic mapped type?.en.md',
  },
  {
    lang: 'it', home: '/it/', archive: '/it/posts/', feed: '/it/index.xml', sitemap: '/it/sitemap.xml', privacy: '/it/privacy/',
    article: '/it/posts/che-diamine-%C3%A8-un-mapped-type-omomorfo/', source: 'Che diamine è un mapped type omomorfo?.it.md',
  },
];

const sitemapIndex = await (await get('/sitemap.xml')).text();
const index = await get('/posts.json');
assert.match(index.headers.get('content-type') ?? '', /^application\/json\b/, '/posts.json should be JSON');
const { posts } = await index.json();

for (const edition of editions) {
  assert.ok(
    sitemapIndex.includes(`<loc>${canonicalOrigin}${edition.sitemap}</loc>`),
    `the sitemap index should list ${edition.sitemap}`,
  );
  const alternate = editions.find(({ lang }) => lang !== edition.lang);
  const articleResponse = await get(edition.article);
  assert.equal(articleResponse.headers.get('cache-control'), 'no-cache', `${edition.article} should be checked again before it is shown`);
  const article = await articleResponse.text();
  const canonical = canonicalOrigin + edition.article;
  assert.ok(article.includes(`<html lang="${edition.lang}"`), `wrong language for ${edition.article}`);
  assert.ok(article.includes(`rel="canonical" href="${canonical}"`), `wrong canonical URL for ${edition.article}`);
  assert.ok(
    article.includes(`hreflang="${alternate.lang}" href="${canonicalOrigin}${alternate.article}"`),
    `missing translation for ${edition.article}`,
  );
  assert.ok(article.includes(`data-provider="${comments}"`), `${edition.article} should load ${comments} comments`);
  const archive = await (await get(edition.archive)).text();
  assert.ok(archive.includes(`href="${edition.article}"`), `${edition.archive} should link to the public article`);
  assert.ok(!archive.includes(draft), `${edition.archive} should exclude drafts`);
  const listed = posts.find((post) => post.path === edition.article);
  assert.equal(listed?.lang, edition.lang, `/posts.json should list ${edition.article}`);
  assert.equal(listed?.source, edition.source, `/posts.json should name the file of ${edition.article}`);
  const home = await (await get(edition.home)).text();
  assert.ok(home.includes('href="/editor/"'), `${edition.home} should link to the editor`);
  assert.ok(home.includes(`href="${edition.privacy}"`), `${edition.home} should link to its privacy notice`);
  const card = `/${edition.lang}/social/site.png`;
  assert.ok(home.includes(`property="og:image" content="${canonicalOrigin}${card}"`), `${edition.home} should share its card`);
  const cardImage = await get(card);
  assert.equal(cardImage.headers.get('content-type'), 'image/png', `${card} should be a PNG image`);
  await cardImage.body?.cancel();
  const notice = await (await get(edition.privacy)).text();
  assert.ok(notice.includes(`<html lang="${edition.lang}"`), `wrong language for ${edition.privacy}`);
  assert.ok(
    notice.includes(`hreflang="${alternate.lang}" href="${canonicalOrigin}${alternate.privacy}"`),
    `missing alternate for ${edition.privacy}`,
  );
  const sitemap = await (await get(edition.sitemap)).text();
  assert.ok(sitemap.includes(`<loc>${canonicalOrigin}${edition.privacy}</loc>`), `missing ${edition.privacy} in the sitemap`);

  const feed = await (await get(edition.feed)).text();
  for (const [path, xml] of [[edition.feed, feed], [edition.sitemap, sitemap]]) {
    assert.ok(xml.includes(canonical), `${path} should link to the public article`);
    assert.ok(!xml.includes(draft), `${path} should exclude drafts`);
  }
}

assert.ok(!posts.some((post) => post.path === draft), '/posts.json should exclude drafts');

// a forum post still shows the card from before the Picos article lost "Part 1"
const formerCard = await get('/en/social/posts/lessons-from-picos-helping-in-a-lock-free-waiter-queue-part-1.png');
assert.equal(formerCard.headers.get('content-type'), 'image/png', 'the card at the former Picos address should stay');
await formerCard.body?.cancel();

const missing = await (await get(draft, 404)).text();
assert.ok(missing.includes('Page not found'), 'the static origin should serve the site 404');
console.log('Site smoke checks passed: health, images, bilingual article URLs, comments provider, feeds, sitemaps, article index, editor link and draft exclusion.');
