import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PUBLIC_SITE_URL = 'https://example.org';
const { truncateDescription, buildSeo } = await import('../src/lib/seo.ts');
const { sitemapIndex, sitemapResponse, sitemapUrlset } = await import('../src/lib/sitemap.ts');

test('mixed descriptions keep Chinese text and never split emoji', () => {
  assert.equal(truncateDescription('A ' + '图'.repeat(200)).length, 155);
  assert.equal(truncateDescription('中文😀😀😀😀😀', 6), '中文😀...');
  assert.equal(truncateDescription(' a   b '), 'a b');
  assert.equal(buildSeo({title:'X', description:'  '}, {site_description:'fallback'}).description, 'fallback');
});

test('sitemap uses absolute URLs, XML escaping and bilingual alternates', async () => {
  const index = sitemapIndex(['pages', 'articles-1']);
  assert.ok(index.includes('<loc>https://example.org/sitemaps/articles-1.xml</loc>'));
  const xml = sitemapUrlset(['/article/7?a=1&b=2']);
  assert.ok(xml.includes('<loc>https://example.org/en/article/7?a=1&amp;b=2</loc>'));
  assert.equal(xml.match(/<loc>/g).length, 2);
  assert.equal(xml.match(/xhtml:link/g).length, 6);
  const response = sitemapResponse(xml);
  assert.equal(response.headers.get('content-type'), 'application/xml; charset=utf-8');
  assert.equal(await response.text(), xml);
});
