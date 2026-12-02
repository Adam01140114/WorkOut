// The Grocery List card (under Calorie Deficit), in headless Chrome through the Mac's own server: add a new item
// with a name, an amount and a picture (uploaded photo, image link, or the emoji from its name), remove items, put a
// saved item back with one tap ("Your items", search), edit and delete saved items, what's kept after a reload, the
// uploaded pictures' storage, the desktop layout and narrow phones. Uses a throwaway data folder; nothing leaves
// the Mac (picture links go to a stand-in host).
// Run: node test/grocery-test.js   (needs Google Chrome and playwright-core; SHOTS=dir saves screenshots)
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-grocery-'));
process.env.DATA_DIR = DATA;
process.env.RATE_LIMIT_SCALE = '20';
process.env.MEAL_AI_FAKE = '1';
const { start } = require('../server/server.js');
const SHOTS = process.env.SHOTS || '';

// A simple picture: a colored circle on a background.
function makePng(w, h, [r, g, b] = [240, 200, 150]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * (w * 3 + 1) + 1 + x * 3, inside = (x - w / 2) ** 2 + (y - h / 2) ** 2 < (Math.min(w, h) * 0.38) ** 2;
    raw[i] = inside ? r : 230; raw[i + 1] = inside ? g : 236; raw[i + 2] = inside ? b : 242;
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

(async () => {
  const server = await start(0, '127.0.0.1');
  const ORIGIN = `http://127.0.0.1:${server.address().port}/`;
  const fails = [];
  const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };
  const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); } };
  const api = (route, body) => fetch(ORIGIN + 'api/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workout-Client': '1' }, body: JSON.stringify(body) });
  await api('auth/signup', { email: 'owner@example.com', password: 'ownerpass1' });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const open = async (viewport, mobile) => {
    const ctx = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
    const page = await ctx.newPage();
    page.__errors = []; page.__outside = [];
    page.on('pageerror', (e) => page.__errors.push(e.message));
    page.on('dialog', (d) => d.accept());
    await ctx.route(/gstatic\.com\/firebasejs\/|googleapis\.com|firebaseio\.com|firebaseapp\.com|anthropic\.com/, (r) => { page.__outside.push(r.request().url()); r.abort(); });
    // Picture links: a stand-in host with one good picture; anything else there is missing.
    await ctx.route(/^https:\/\/pictures\.example\.test\//, (r) => /eggs\.png$/.test(r.request().url())
      ? r.fulfill({ status: 200, contentType: 'image/png', body: makePng(120, 120, [250, 245, 225]) }) : r.fulfill({ status: 404, body: 'missing' }));
    return { ctx, page };
  };
  const visible = (page, id) => page.evaluate((id) => { const e = document.getElementById(id); if (!e || e.classList.contains('hidden')) return false; for (let x = e; x; x = x.parentElement) if (getComputedStyle(x).display === 'none') return false; return true; }, id);
  const signIn = async (page) => {
    await page.goto(ORIGIN);
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#loginEmail', 'owner@example.com');
    await page.fill('#loginPassword', 'ownerpass1');
    await page.click('#loginBtn');
  };
  const waitApp = async (page) => {
    await page.waitForFunction(() => !document.getElementById('appContent').classList.contains('hidden') && typeof userProfile !== 'undefined' && userProfile, null, { timeout: 15000 });
    await page.waitForTimeout(600);
    if (await visible(page, 'weightLoggingModal')) await page.click('#closeWeightModal');
  };
  const nutritionTab = async (page) => {
    for (let i = 0; i < 5; i++) {
      await page.click('.mobile-indicator:nth-child(2)');
      await page.waitForTimeout(800);
      if (await page.evaluate(() => document.getElementById('mobile-slide-2').classList.contains('active'))) return;
    }
    throw new Error('the Nutrition tab would not stay open');
  };
  const card = '#mobile-slide-2 [data-grocery-card]';
  const rows = (page, c = card) => page.$$eval(`${c} .grocery-row`, (els) => els.map((e) => ({
    name: e.querySelector('.grocery-name').textContent, amount: e.querySelector('.grocery-amount').textContent,
    img: (e.querySelector('.grocery-pic img') || {}).src || '', emoji: e.querySelector('.grocery-pic img') ? '' : e.querySelector('.grocery-pic').textContent })));
  const tiles = (page) => page.$$eval('#groceryPick [data-grocery-pick] .grocery-tile-name', (els) => els.map((e) => e.textContent));
  const imageCount = (page) => page.evaluate(async () => (await imagesCollection().get()).size);

  try {
    let { ctx, page } = await open({ width: 390, height: 844 }, true);
    await signIn(page);
    await page.waitForFunction(() => !document.getElementById('profileModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#setupAge', '30'); await page.fill('#setupHeightFt', '5'); await page.fill('#setupHeightIn', '10'); await page.fill('#setupWeight', '176');
    await page.click('#saveProfileBtn');
    await waitApp(page);
    await nutritionTab(page);

    // ---- the site's name and icon (Dec 1, 2026: "Fitness Tracker", a dumbbell favicon)
    check('the site is called Fitness Tracker (tab, sign-in screen, desktop header)', (await page.title()) === 'Fitness Tracker' &&
      await page.evaluate(() => document.querySelector('.auth-brand-name').textContent === 'Fitness Tracker' && document.querySelector('.desktop-container h1, h1').textContent === 'Fitness Tracker'));
    const icons = await page.evaluate(async () => Promise.all([...document.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')].map(async (l) => {
      const res = await fetch(l.href); return { rel: l.rel, type: res.headers.get('content-type'), ok: res.ok, size: (await res.arrayBuffer()).byteLength };
    })));
    check('its icons load: favicon.svg, a 32px PNG and the iPhone icon', icons.length === 3 && icons.every((i) => i.ok && i.size > 200 && /^image\//.test(i.type)), icons);

    // ---- the card, right under Calorie Deficit
    const order = await page.$$eval('#mobile-slide-2 .m-card h2', (hs) => hs.map((h) => h.textContent));
    check('the Grocery List card is right under Calorie Deficit', order.indexOf('Grocery List') === order.indexOf('Calorie Deficit') + 1, order);
    check('empty: "Nothing on your list" and how to start', (await page.textContent(`${card} [data-grocery-sub]`)) === 'Nothing on your list' &&
      /Tap Add item/.test(await page.textContent(`${card} [data-grocery-list]`)));
    await page.locator(card).scrollIntoViewIfNeeded();
    await shot(page, 'g01-phone-empty');

    // ---- the first item: name, amount, uploaded photo
    await page.click(`${card} [data-grocery-add]`);
    await page.waitForSelector('#groceryAddModal:not(.hidden)');
    check('Add item: no saved items yet, so just "New item", closed until tapped', !(await visible(page, 'groceryPickSection')) && await visible(page, 'groceryNewSection') &&
      !(await page.evaluate(() => document.getElementById('groceryNewSection').open)) && !(await page.isVisible('#groceryNewName')) &&
      /first item/.test(await page.textContent('#groceryAddSubtitle')));
    await shot(page, 'g02a-phone-add-closed');
    await page.click('#groceryNewSection > summary');
    check('tap "New item": the form opens', await page.isVisible('#groceryNewName'));
    await page.fill('#groceryNewName', 'Milk');
    await page.fill('#groceryNewAmount', '1 gallon');
    check('the picture starts as the emoji for the name', (await page.textContent('#groceryNewImagePreview')) === '🥛');
    await page.setInputFiles('#groceryNewImageFile', { name: 'milk.png', mimeType: 'image/png', buffer: makePng(600, 400, [250, 250, 250]) });
    await page.waitForSelector('#groceryNewImagePreview img');
    check('upload a photo: it shows in the picture box', true);
    await shot(page, 'g02-phone-new-item');
    await page.click('#groceryNewAdd');
    check('Add to list: "Added Milk.", the form is cleared for the next one', /Added Milk/.test(await page.textContent('#groceryAddStatus')) &&
      (await page.inputValue('#groceryNewName')) === '' && !(await page.$('#groceryNewImagePreview img')));
    check('...with room above the note', await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#groceryAddStatus > div')).marginTop) >= 14));
    await shot(page, 'g02b-phone-added-note');
    await page.waitForTimeout(1600);
    check('...and the note is gone after about a second', (await page.textContent('#groceryAddStatus')).trim() === '');
    let r = await rows(page);
    check('Milk is on the list with its amount and photo', r.length === 1 && r[0].name === 'Milk' && r[0].amount === '1 gallon' && r[0].img.startsWith('data:image/jpeg'), r);
    check('the form says it needs a name, and that note stays', await (async () => { await page.click('#groceryNewAdd'); await page.waitForTimeout(1500);
      return /Type a name/.test(await page.textContent('#groceryAddStatus')); })());

    // more: an emoji picture, a picture link, a broken link, and Enter to add
    check('now "Your items" shows (Milk is on the list, so nothing to pick yet)', await visible(page, 'groceryPickSection') && (await tiles(page)).length === 0 &&
      /already on the list/.test(await page.textContent('#groceryPick')));
    await page.fill('#groceryNewName', 'Bananas');
    await page.press('#groceryNewName', 'Enter');
    await page.fill('#groceryNewName', 'Eggs'); await page.fill('#groceryNewAmount', 'dozen, large');
    await page.fill('#groceryNewImageUrl', 'https://pictures.example.test/eggs.png');
    await page.click('#groceryNewAdd');
    await page.fill('#groceryNewName', 'Paper towels');
    await page.fill('#groceryNewImageUrl', 'https://pictures.example.test/gone.png');
    await page.click('#groceryNewAdd');
    await page.fill('#groceryNewName', 'Oat bread');
    await page.fill('#groceryNewImageUrl', 'not a link');
    await page.click('#groceryNewAdd');
    check('a picture link has to be a web link', /https:\/\//.test(await page.textContent('#groceryAddStatus')));
    await page.fill('#groceryNewImageUrl', '');
    await page.click('#groceryNewAdd');
    await page.click('#closeGroceryAdd');
    await page.waitForTimeout(500);
    r = await rows(page);
    check('5 items, in the order added', r.map((x) => x.name).join() === 'Milk,Bananas,Eggs,Paper towels,Oat bread' && (await page.textContent(`${card} [data-grocery-sub]`)) === '5 items to buy', r);
    check('no picture: the emoji for the name (🍌 for Bananas)', r[1].emoji === '🍌' && !r[1].img, r[1]);
    check('a picture link shows the picture', r[2].img === 'https://pictures.example.test/eggs.png' && r[2].amount === 'dozen, large', r[2]);
    check('a link that doesn\'t load shows an emoji instead (a cart for things that aren\'t food)', !r[3].img && r[3].emoji === '🛒', r[3]);
    await page.locator(card).scrollIntoViewIfNeeded();
    await shot(page, 'g03-phone-list');

    // ---- remove: off the list, still a saved item
    await page.click(`${card} .grocery-row:has-text("Milk") [data-grocery-remove]`);
    r = await rows(page);
    check('✕ takes Milk off the list', r.length === 4 && !r.some((x) => x.name === 'Milk'), r);
    await page.click(`${card} .grocery-row:has-text("Bananas") [data-grocery-remove]`);
    await page.click(`${card} .grocery-row:has-text("Eggs") [data-grocery-remove]`);
    check('remove two more: 2 left', (await rows(page)).length === 2);

    // ---- reuse: saved items come back with one tap, with their amount and picture
    await page.click(`${card} [data-grocery-add]`);
    await page.waitForSelector('#groceryAddModal:not(.hidden)');
    check('opening Add item again: both sections closed, "Your items · 3" on the title', await page.evaluate(() =>
      !document.getElementById('groceryPickSection').open && !document.getElementById('groceryNewSection').open) &&
      (await page.textContent('#groceryPickSection > summary')).replace(/\s+/g, ' ').trim() === 'Your items· 3' && !(await page.isVisible('#grocerySearch')),
      await page.textContent('#groceryPickSection > summary'));
    await page.click('#groceryPickSection > summary');
    let t = await tiles(page);
    check('"Your items" lists the 3 saved items not on the list', t.length === 3 && ['Milk', 'Bananas', 'Eggs'].every((n) => t.includes(n)), t);
    check('...each with its picture and amount', await page.evaluate(() => {
      const milk = [...document.querySelectorAll('#groceryPick [data-grocery-pick]')].find((b) => b.textContent.includes('Milk'));
      return !!milk.querySelector('img') && milk.querySelector('.grocery-tile-amount').textContent === '1 gallon';
    }));
    await shot(page, 'g04-phone-your-items');
    await page.click('#groceryPick [data-grocery-pick]:has-text("Milk")');
    check('one tap puts Milk back: "Added Milk.", its tile goes', /Added Milk/.test(await page.textContent('#groceryAddStatus')) && !(await tiles(page)).includes('Milk'));
    await page.fill('#grocerySearch', 'ban');
    t = await tiles(page);
    check('search narrows "Your items"', t.length === 1 && t[0] === 'Bananas', t);
    await page.fill('#grocerySearch', 'Greek yogurt');
    check('no match: says so, and offers it as a new item', /None of your items match/.test(await page.textContent('#groceryPick')) &&
      await page.isVisible('[data-grocery-new-from-search]'));
    await shot(page, 'g05-phone-search');
    await page.click('[data-grocery-new-from-search]');
    check('...which opens "New item" with the name filled in', await page.isVisible('#groceryNewName') && (await page.inputValue('#groceryNewName')) === 'Greek yogurt');
    await page.setInputFiles('#groceryNewImageFile', { name: 'yogurt.png', mimeType: 'image/png', buffer: makePng(300, 300, [235, 235, 255]) });
    await page.waitForSelector('#groceryNewImagePreview img');
    await page.click('#groceryNewAdd');
    await page.fill('#groceryNewName', 'bananas');
    await page.fill('#groceryNewAmount', '6');
    await page.click('#groceryNewAdd');
    const items = await page.evaluate(() => Object.values(groceryItems).map((i) => i.name));
    check('typing a saved item\'s name again reuses it (no copy), with the new amount', items.filter((n) => /bananas/i.test(n)).length === 1 &&
      await page.evaluate(() => Object.values(groceryItems).find((i) => i.name === 'Bananas').amount === '6'), items);
    await page.click('#closeGroceryAdd');
    r = await rows(page);
    check('the list: Paper towels, Oat bread, Milk, Greek yogurt, Bananas', r.map((x) => x.name).join() === 'Paper towels,Oat bread,Milk,Greek yogurt,Bananas', r.map((x) => x.name));
    check('Milk came back with its photo and amount', r[2].img.startsWith('data:image/jpeg') && r[2].amount === '1 gallon', r[2]);

    // ---- edit a saved item
    await page.click(`${card} .grocery-row:has-text("Milk") [data-grocery-edit]`);
    await page.waitForSelector('#groceryItemModal:not(.hidden)');
    check('tap an item: its name, amount and picture to edit', (await page.inputValue('#groceryEditName')) === 'Milk' &&
      (await page.inputValue('#groceryEditAmount')) === '1 gallon' && !!(await page.$('#groceryEditImagePreview img')));
    await page.fill('#groceryEditAmount', '2 gallons, 2%');
    await shot(page, 'g06-phone-edit');
    await page.fill('#groceryEditName', 'bananas');
    await page.click('#groceryEditSave');
    check('two items can\'t have the same name', /already have an item called bananas/.test(await page.textContent('#groceryItemStatus')));
    await page.fill('#groceryEditName', 'Whole milk');
    await page.click('#groceryEditSave');
    await page.waitForSelector('#groceryItemModal.hidden', { state: 'attached' });
    r = await rows(page);
    check('Save: the list shows the new name and amount', r[2].name === 'Whole milk' && r[2].amount === '2 gallons, 2%', r[2]);

    // ---- delete a saved item: off the list and out of "Your items"; its uploaded photo goes too
    await page.waitForTimeout(800);
    const before = await imageCount(page);
    await page.click(`${card} .grocery-row:has-text("Greek yogurt") [data-grocery-edit]`);
    await page.click('#groceryEditForget');
    await page.waitForSelector('#groceryItemModal.hidden', { state: 'attached' });
    check('Delete from my items: gone from the list and the saved items', !(await rows(page)).some((x) => x.name === 'Greek yogurt') &&
      !(await page.evaluate(() => Object.values(groceryItems).some((i) => i.name === 'Greek yogurt'))));
    await page.waitForTimeout(1200);
    check('...and its uploaded photo is removed from the picture store (Milk\'s stays)', before === 2 && (await imageCount(page)) === 1, [before, await imageCount(page)]);

    // ---- after a reload everything is still there (saved with the rest of the data on the Mac)
    await page.reload();
    await waitApp(page);
    await nutritionTab(page);
    await page.waitForFunction(() => document.querySelectorAll('#mobile-slide-2 [data-grocery-card] .grocery-row').length === 4 &&
      !!document.querySelector('#mobile-slide-2 [data-grocery-card] .grocery-pic img[src^="data:"]'), null, { timeout: 10000 });
    r = await rows(page);
    check('after a reload: the same list, amounts and pictures', r.map((x) => x.name).join() === 'Paper towels,Oat bread,Whole milk,Bananas' &&
      r[2].img.startsWith('data:image/jpeg') && r[3].amount === '6', r);
    await page.click(`${card} [data-grocery-add]`);
    t = await tiles(page);
    check('...and "Your items" still has Eggs to put back', t.length === 1 && t[0] === 'Eggs', t);
    await page.click('#closeGroceryAdd');

    // ---- narrow phones: nothing sticks out
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(400);
    check('320px wide: the card and its rows fit', await page.evaluate(() => {
      const c = document.querySelector('#mobile-slide-2 [data-grocery-card]').getBoundingClientRect();
      return c.right <= window.innerWidth + 0.5 && [...document.querySelectorAll('#mobile-slide-2 .grocery-row')].every((r) => r.getBoundingClientRect().right <= c.right + 0.5);
    }));
    await page.click(`${card} [data-grocery-add]`);
    await page.click('#groceryPickSection > summary');
    await page.click('#groceryNewSection > summary');
    check('320px wide: Add item fits too, with both sections open', await page.evaluate(() => { const m = document.querySelector('#groceryAddModal .modal'); return m.scrollWidth <= m.clientWidth + 1; }));
    await shot(page, 'g07-phone-320-add');
    await page.click('#closeGroceryAdd');
    check('nothing outside the Mac was contacted', page.__outside.length === 0, page.__outside);
    check('no page errors (phone)', page.__errors.length === 0, page.__errors);
    await ctx.close();

    // ---- desktop
    ({ ctx, page } = await open({ width: 1280, height: 900 }, false));
    await signIn(page);
    await waitApp(page);
    const desk = '.desktop-container [data-grocery-card]';
    await page.waitForFunction((d) => document.querySelectorAll(d + ' .grocery-row').length === 4, desk, { timeout: 10000 });
    const deskOrder = await page.$$eval('.desktop-container section.card > h2, .desktop-container section.card .deficit-card > h2', (hs) => hs.map((h) => h.textContent));
    check('desktop: Grocery List comes right after Calorie Deficit, and there\'s no My Foods', deskOrder.indexOf('Grocery List') === deskOrder.indexOf('Calorie Deficit') + 1 &&
      !deskOrder.includes('My Foods') && !(await page.$('#desktopFoodChart')), deskOrder);
    await page.locator(desk).scrollIntoViewIfNeeded();
    await shot(page, 'g10-desktop-list');
    await page.click(`${desk} [data-grocery-add]`);
    await page.waitForSelector('#groceryAddModal:not(.hidden)');
    await shot(page, 'g11a-desktop-add-closed');
    await page.click('#groceryPickSection > summary');
    await page.click('#groceryPick [data-grocery-pick]:has-text("Eggs")');
    await shot(page, 'g11-desktop-add');
    await page.click('#closeGroceryAdd');
    check('desktop: put Eggs back on the list', (await rows(page, desk)).some((x) => x.name === 'Eggs'));
    await page.click(`${desk} .grocery-row:has-text("Eggs") [data-grocery-edit]`);
    await shot(page, 'g12-desktop-edit');
    await page.click('#groceryEditCancel');
    check('no page errors (desktop)', page.__errors.length === 0, page.__errors);
    await ctx.close();
  } catch (e) {
    console.error(e);
    fails.push('crashed');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join('; ')}` : '\nAll grocery list checks passed.');
    process.exit(fails.length ? 1 : 0);
  }
})();
