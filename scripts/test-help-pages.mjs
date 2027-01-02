import { chromium } from 'playwright-core';
import express from 'express';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import assert from 'node:assert/strict';

const {packageVersion} = JSON.parse(readFileSync('apps/web/src/shared/config/chatgpt-plugin.json', 'utf8'));
const server = express()
  // Match Caddy's public page rewrite before Express encounters Next's segment directories.
  .use((req, _res, next) => {
    if (/^\/(about|guide|support|terms|privacy)$/.test(req.path))
      req.url = req.url.replace(req.path, req.path + '.html');
    next();
  })
  .use(
    express.static('apps/web/out', { extensions: ['html'], redirect: false }),
  )
  .listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ channel: 'chrome' });
try {
  for (const locale of ['ko-KR', 'en-US'])
    for (const theme of ['day', 'night'])
      for (const width of [390, 1400]) {
        const page = await browser.newPage({
          locale,
          viewport: { width, height: 850 },
          permissions: ['clipboard-read', 'clipboard-write'],
        });
        page.setDefaultTimeout(5000);
        await page.addInitScript(
          (t) => localStorage.setItem('cibo.appearance', t),
          theme,
        );
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        const ko = locale === 'ko-KR';
        for (const path of ['guide', 'support']) {
          await page.goto(origin + '/' + path + '.html');
          await page
            .locator('.public-site[data-appearance="' + theme + '"]')
            .waitFor();
          await page
            .getByRole('heading', {
              level: 1,
              name:
                path === 'guide'
                  ? ko
                    ? '사용 가이드'
                    : 'User guide'
                  : ko
                    ? '고객지원'
                    : 'Support',
            })
            .waitFor();
          assert.equal(await page.locator('.archive-navigation a').count(), 5);
          assert.equal(
            await page
              .locator('.archive-navigation [aria-current]')
              .getAttribute('href'),
            '/' + path,
          );
          if (path === 'guide') {
            const sections = await page.locator('.manual-group section[id]').evaluateAll(
              nodes => nodes.map(node => node.id),
            );
            assert.deepEqual(sections, [
              'start', 'install', 'connect', 'storage', 'permissions', 'mail',
              'try', 'copy', 'project', 'renew', 'faq',
            ]);
            for (const id of sections)
              assert.ok(await page.locator('.manual-layout nav a[href="#' + id + '"]').count(), id);
            const zip = page.locator('#install a[download][href$=".zip"]');
            assert.equal(await zip.count(), 1);
            assert.equal(await zip.isVisible(), false);
            await page.locator('#install details').filter({has:page.locator('a[href$=".zip"]')}).locator('summary').click();
            assert.ok(await zip.isVisible());
            const file = await zip.getAttribute('href');
            assert.equal(file, '/downloads/cibo-drive-' + packageVersion + '.zip');
            const response = await page.request.get(origin + file);
            assert.ok(response.ok());
            assert.deepEqual(await response.body(), readFileSync('apps/web/public' + file));
          } else {
            for (const q of await page.locator('summary').all())
              await q.click();
            await page.locator('#contact button').click();
            await page
              .locator('#contact [role=status]')
              .getByText(ko ? /복사했습니다/ : /Copied/)
              .waitFor();
            assert.match(
              await page.locator('#contact .help-links a').getAttribute('href'),
              /^https:\/\/docs.google.com\/forms\/d\/e\/.+\/viewform$/,
            );
          }
          if (process.env.HELP_SHOTS)
            await page.screenshot({
              path:
                process.env.HELP_SHOTS +
                '/' +
                path +
                locale +
                theme +
                width +
                '.png',
              fullPage: true,
            });
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            path + locale + theme + width,
          );
          await page
            .locator('.language-selector:is(select),.language-selector select')
            .selectOption(ko ? 'en' : 'ko');
          await page
            .locator('html[lang="' + (ko ? 'en' : 'ko') + '"]')
            .waitFor();
          await page
            .locator('.language-selector:is(select),.language-selector select')
            .selectOption('auto');
        }
        for (const path of ['privacy', 'terms']) {
          await page.goto(origin + '/' + path + '.html');
          await page
            .locator('html[lang="' + (ko ? 'ko' : 'en') + '"]')
            .waitFor();
          await page
            .locator('.public-site[data-appearance="' + theme + '"]')
            .waitFor();
          const support = page.locator('#support');
          assert.match(
            await support.innerText(),
            ko ? /30일 이내.*수동/ : /Within 30 days.*manually/,
          );
          assert.equal(
            await page.locator('a[href="/support#contact"]').count(),
            1,
          );
          assert.equal(
            await page.locator('time').getAttribute('datetime'),
            '2026-12-29',
          );
          if (!ko)
            assert.doesNotMatch(
              await page.locator('article').innerText(),
              /[가-힣]/,
            );
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          );
          await page.locator('.policy-contents a[href="#support"]').click();
          assert.ok(page.url().endsWith('#support'));
        }
        await page.goto(origin + '/guide');
        await page.locator('.archive-navigation a[href="/guide"][aria-current]').waitFor();
        await page.getByRole('heading', { level: 1, name: ko ? '사용 가이드' : 'User guide' }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        const rail = await page.locator('.archive-rail').elementHandle();
        const height = await rail.evaluate(el => el.offsetHeight);
        for (const route of ['support','terms','privacy','about','guide']) {
          const link = page.locator('.archive-navigation a[href="/' + route + '"]');
          await link.scrollIntoViewIfNeeded();
          const before = await link.boundingBox();
          await link.click();
          await page.locator('.archive-navigation a[aria-current][href="/' + route + '"]').waitFor();
          assert.equal(await rail.evaluate(el => el.isConnected && el.offsetHeight), height);
          assert.ok(Math.abs((await link.boundingBox()).x - before.x) <= 1, route);
        }
        assert.deepEqual(errors, []);
        console.log(locale, theme, width, 'OK');
        await page.close();
      }
} finally {
  await browser.close();
  server.close();
}
