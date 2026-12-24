// Optional offline geometry test. Run with Playwright and its browser installed:
// node tests/fullscreen.browser.cjs webkit  (or chromium)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const engine = process.argv[2] || 'chromium';
const root = path.resolve(__dirname, '..');

async function check() {
  const browser = await require('playwright')[engine].launch({ executablePath: process.env.BROWSER_PATH });
  try {
    const page = await browser.newPage({ isMobile: true, hasTouch: true });
    // Use the real app with a blank iframe. Supply synthetic notch/home-indicator
    // insets because desktop browser engines otherwise report zero.
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://app.test') return route.fulfill({ contentType: 'text/html', body: '' });
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html',
        body: fs.readFileSync(path.join(root, 'index.html'), 'utf8')
          .replace(/env\(safe-area-inset-(\w+)(?:, 0px)?\)/g, 'var(--$1, 0px)') });
      return route.fulfill({ path: path.join(root, path.basename(url.pathname)) });
    });
    await page.goto('https://app.test/');
    await page.evaluate(() => {
      const card = document.getElementById('card');
      window.originalFrame = document.getElementById('yt');
      card.classList.add('playing');
      setBig(true);
      document.getElementById('seek-time').textContent = '10:30 / 12:00';
    });
    for (const [width, height, top = 0, side = 0, bottom = 0] of [
      [390, 844, 47, 0, 34], [844, 390, 0, 47, 21], [844, 310, 0, 47],
      [932, 430, 0, 59, 21], [320, 568], [768, 1024], [1280, 720], [1920, 800], [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      for (const state of ['hushed', 'playing', 'finish']) {
        const { frame, controls, same, reachable } = await page.evaluate(({top, side, bottom, state}) => {
          const card = document.getElementById('card');
          for (const [key, px] of Object.entries({top, left:side, right:side, bottom}))
            card.style.setProperty('--' + key, px + 'px');
          card.classList.toggle('hushed', state === 'hushed');
          card.classList.toggle('endzone', state === 'finish');
          document.getElementById('finish-routine').hidden = state !== 'finish';
          const box = el => el.getBoundingClientRect().toJSON();
          const controls = [...card.querySelectorAll('button, input, .seek-time, .hush')].map(box).filter(r => r.width);
          const frame = box(originalFrame);
          // YouTube's native fullscreen button can sit above the timeline.
          const target = document.elementFromPoint(frame.right - 48, frame.bottom - 104);
          const reachable = target === originalFrame;
          return { frame, controls, same: originalFrame === document.getElementById('yt'), reachable };
        }, {top, side, bottom, state});
        const label = engine + ' ' + width + 'x' + height + ' ' + state;
        assert.ok(same && frame.width > 0 && frame.height > 0, label);
        assert.equal(reachable, true, label + ' blocked native fullscreen');
        assert.equal(frame.left, side, label);
        assert.equal(frame.right, width - side, label);
        assert.equal(frame.top, top, label);
        assert.ok(controls.length >= (state === 'hushed' ? 2 : 6), label);
        for (const r of controls) {
          assert.ok(r.top >= frame.bottom && r.bottom <= height - bottom &&
            r.left >= side && r.right <= width - side, label + ' ' + JSON.stringify({frame, r}));
        }
      }
    }
    console.log(engine + ' passed 27 fullscreen layouts');
  } finally { await browser.close(); }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
