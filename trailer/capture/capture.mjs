// Records table footage for the trailer from a LOCAL copy of the site. Made-up players only.
//   BASE_URL=http://localhost:3077 OUT=/tmp/tr/cap node capture.mjs
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
const require = createRequire('/home/user/rsdp-poker-live/package.json');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL;
if (!BASE || /fly\.dev/.test(BASE)) throw new Error('local copies only');
const OUT = process.env.OUT ?? '/tmp/tr/cap';
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const marks = [];
const mark = (name) => { marks.push([Date.now() / 1000, name]); console.log('mark', name); writeFileSync(`${OUT}/marks.json`, JSON.stringify(marks)); };

async function open(viewport, phone = false) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone });
  // The game lettering on the felt is being restyled (John, 2026-12-29), so it is kept out of the footage.
  await ctx.addInitScript(() => { const add = () => { const st = document.createElement('style'); st.textContent = '.felt-game{display:none!important}'; document.documentElement.appendChild(st); }; if (document.documentElement) add(); else document.addEventListener('DOMContentLoaded', add); });
  const p = await ctx.newPage();
  p.setDefaultTimeout(30_000);
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => console.log('pageerror', e.message));
  return p;
}
async function cast(p, name) {
  mkdirSync(`${OUT}/${name}`, { recursive: true });
  const cdp = await p.context().newCDPSession(p);
  cdp.on('Page.screencastFrame', (f) => {
    writeFileSync(`${OUT}/${name}/${f.metadata.timestamp.toFixed(3)}.jpg`, Buffer.from(f.data, 'base64'));
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 });
  return cdp;
}
function bot(p, style = 'call') {
  const b = { p, style, stop: false, rit: true };
  b.done = (async () => {
    while (!b.stop && !p.isClosed()) {
      try {
        const bar = p.locator('.action-bar.my-turn');
        if (!b.pause && (await bar.count())) {
          await p.waitForTimeout(b.think ?? 700);
          const texts = await bar.locator('.buttons button').allInnerTexts();
          const click = async (re) => {
            const now = await bar.locator('.buttons button').allInnerTexts();
            const i = now.findIndex((t) => re.test(t));
            if (i < 0) return false;
            await bar.locator('.buttons button').nth(i).click({ timeout: 2000 });
            return true;
          };
          const opener = bar.locator('.buttons button.primary[aria-expanded="false"]');
          let opened = false;
          if ((b.style === 'shove' || (b.style === 'mixed' && Math.random() < (b.raise ?? 0.12))) && (await opener.count())) {
            await opener.click({ timeout: 2000 });
            await p.waitForTimeout(150);
            opened = true;
          }
          if (texts.some((t) => /Run it twice/.test(t))) await click(/^Run it twice/);
          else if (texts.some((t) => /Stand pat|^Draw/.test(t))) await click(/Stand pat|^Draw/);
          else if (b.style === 'shove') {
            const allIn = bar.locator('.presets button:has-text("All in")');
            if (await allIn.count()) {
              await allIn.click({ timeout: 2000 });
              await p.waitForTimeout(400);
              (await click(/^All in/)) || (await click(/^(Call|Check|Bring)/));
            } else (await click(/^All in|\(all in\)/)) || (await click(/^(Call|Check|Bring|Raise|Bet|Complete)/));
          } else if (b.style === 'mixed' && (opened || Math.random() < (b.raise ?? 0.12))) {
            const pot = bar.locator('.presets button:has-text("½ pot")');
            if (await pot.count()) {
              await pot.click({ timeout: 2000 });
              await p.waitForTimeout(400);
              (await click(/^(Raise|Bet|All in)/)) || (await click(/^(Check|Call|Bring)/));
            } else await click(/^(Check|Call|Bring)/);
          } else if (b.style === 'fold') (await click(/^Check$/)) || (await click(/^Fold/)) || (await click(/^(Bring)/));
          else await click(/^(Check|Call|Bring)/);
        }
        const rebuy = p.locator('.banner button:has-text("Add chips")');
        if (!b.norebuy && (await rebuy.count())) {
          await rebuy.click({ timeout: 2000 });
          await p.locator('.modal button.primary').click({ timeout: 3000 });
        }
      } catch {}
      try { await p.waitForTimeout(250); } catch { break; }
    }
  })();
  return b;
}
const handOver = (p, timeout = 120_000) => p.locator('.pot.result').first().waitFor({ timeout });
const handGone = (p) => p.locator('.pot.result').first().waitFor({ state: 'detached', timeout: 60_000 });

const DESK = { width: 1920, height: 1080 };
const hero = await open(DESK);
const names = ['Maya', 'Dev', 'Rosa', 'Theo', 'Kit'];
const others = [];
for (const n of names) others.push(await open(n === 'Rosa' ? { width: 390, height: 844 } : { width: 1280, height: 800 }, n === 'Rosa'));
const rosa = others[2];

async function settings(fn) {
  await hero.locator('button:has-text("Table settings")').first().evaluate((e) => e.click());
  await hero.locator('.modal').waitFor();
  await fn();
  await hero.click('.modal button:has-text("Save")');
  await hero.locator('.modal').waitFor({ state: 'detached' }).catch(() => {});
}
const gameMenu = () => hero.locator('.modal select').filter({ has: hero.locator('option[value="plo4"]') }).first();
const closeDrawer = async () => { await hero.waitForTimeout(300); if (await hero.locator('.side.drawer.open').count()) await hero.locator('.drawer-button').click().catch(() => {}); };

try {
  await hero.goto(BASE);
  await hero.waitForTimeout(1000);
  await hero.screenshot({ path: `${OUT}/home.png` });
  const heroCast = await cast(hero, 'hero');
  mark('home');
  await hero.waitForTimeout(600);
  await hero.locator('input[required]').pressSequentially('Riley', { delay: 130 });
  await hero.waitForTimeout(500);
  mark('typed');
  await hero.click('button:has-text("Create table")');
  await hero.waitForURL(/\/t\//);
  const url = hero.url();
  mark('table');
  await hero.waitForTimeout(800);
  await hero.locator('.seat.empty button').first().click();
  await hero.click('button:has-text("Sit down")');
  await hero.waitForSelector('.seat.me');
  await closeDrawer();
  await hero.waitForTimeout(1200);
  mark('sat');
  for (const [i, p] of others.entries()) {
    await p.goto(url);
    await p.locator('.seat.empty button').first().click();
    await p.fill('.modal input[required]', names[i]);
    await p.click('button:has-text("Ask to sit")');
    await hero.waitForTimeout(500);
    if (!(await hero.locator('.request button:has-text("Approve")').count())) { console.log('approve needs the drawer'); await hero.locator('.drawer-button').click(); }
    await hero.locator('.request button:has-text("Approve")').first().evaluate((e) => e.click());
    await closeDrawer();
    await p.waitForSelector('.seat.me');
    mark('joined ' + names[i]);
  }
  await settings(async () => {
    await hero.click('.tabs button:has-text("Rules")');
    await hero.locator('label:has-text("Run it twice") select, .field:has-text("Run it twice") select').first().selectOption('ask');
    console.log('tabs', (await hero.locator('.modal .tabs button').allInnerTexts()).join(' | '));
    await hero.click('.modal .tabs button:has-text("Seat")');
    await hero.locator('label.toggle:has-text("Approve rebuys") input').uncheck();
  });
  await closeDrawer();
  await hero.waitForTimeout(1500);
  mark('seated');
  await cast(rosa, 'phone');
  const bots = others.map((p, i) => bot(p, i % 2 ? 'mixed' : 'call'));
  const hb = bot(hero, 'mixed');
  hb.think = 1100;
  await hero.locator('button:has-text("Start game")').first().evaluate((e) => e.click());
  await closeDrawer();
  mark('start');
  hero.locator('.board-row .playing-card').nth(3).waitFor({ timeout: 120000 }).then(async () => { await hero.waitForTimeout(1500); await hero.screenshot({ path: `${OUT}/nlhe-mid.png` }); await rosa.screenshot({ path: `${OUT}/nlhe-mid-phone.png` }); }).catch(() => {});
  for (let h = 1; h <= 2; h++) {
    await handOver(hero);
    mark(`nlhe result ${h}`);
    await hero.screenshot({ path: `${OUT}/nlhe-result-${h}.png` });
    await handGone(hero);
    mark(`nlhe next ${h}`);
  }
  // Run it twice: hero and Maya shove, the rest fold.
  hb.style = 'shove'; bots[0].style = 'shove'; hb.norebuy = true; for (const b of bots) b.norebuy = true;
  for (const b of bots.slice(1)) b.style = 'fold';
  mark('rit hand');
  await handOver(hero);
  mark('rit result');
  await hero.waitForTimeout(4500);
  mark('rit held');
  await hero.screenshot({ path: `${OUT}/rit-result.png` });
  await rosa.screenshot({ path: `${OUT}/rit-phone.png` });
  // Bomb pot.
  hb.style = 'call'; for (const b of bots) { b.style = 'call'; b.norebuy = false; } hb.norebuy = false;
  await hero.locator('.pot.result').first().waitFor({ state: 'detached', timeout: 60000 }).catch(() => {});
  await hero.locator('button:has-text("Bomb pot next hand")').first().evaluate((e) => e.click());
  await closeDrawer();
  await hero.locator('.topbar:has-text("Bomb pot")').waitFor({ timeout: 90_000 });
  mark('bomb hand');
  await handOver(hero);
  mark('bomb result');
  await hero.screenshot({ path: `${OUT}/bomb-result.png` });
  hb.think = 350; for (const b of bots) b.think = 350;
  for (const [game, label] of [[/Omaha/, 'plo'], [/Stud$/, 'stud'], [/Razz/, 'razz'], [/Badugi/, 'badugi']]) {
    await settings(async () => {
      await hero.click('.tabs button:has-text("Game")');
      const opts = await gameMenu().locator('option').evaluateAll((os) => os.map((o) => [o.value, o.textContent]));
      if (label === 'plo') console.log('games', opts.map((o) => o.join('=')).join(' | '));
      await gameMenu().selectOption(opts.find((o) => game.test(o[1]))[0]);
    });
    await closeDrawer();
    await handGone(hero).catch(() => {});
    await hero.waitForTimeout(3000); // the switch happens at the next deal
    // wait for a hand of the new game: result of the hand in between, then the new one
    const want = label === 'plo' ? 4 : label === 'badugi' ? 4 : 3;
    await hero.waitForFunction((n) => document.querySelectorAll('.seat.me .playing-card').length >= n && !document.querySelector('.pot.result'), want, { timeout: 180_000 });
    mark(`${label} hand`);
    await hero.waitForTimeout(label === 'plo' ? 9000 : 6000);
    await hero.screenshot({ path: `${OUT}/${label}-mid.png` });
    await rosa.screenshot({ path: `${OUT}/${label}-mid-phone.png` });
    await handOver(hero, 180_000);
    mark(`${label} result`);
    await hero.screenshot({ path: `${OUT}/${label}-result.png` });
    await rosa.screenshot({ path: `${OUT}/${label}-phone.png` });
  }
  hb.stop = true; for (const b of bots) b.stop = true;
  await Promise.all([hb.done, ...bots.map((b) => b.done)]);
  mark('end');
  // Stills of other pages.
  for (const pg of ['fairness', 'transparency', 'roadmap']) {
    const s = await open(DESK);
    await s.goto(`${BASE}/${pg}`);
    await s.waitForTimeout(1200);
    await s.screenshot({ path: `${OUT}/${pg}.png` });
    await s.context().close();
  }
} catch (e) {
  console.log('FAILED', e.message);
  await hero.screenshot({ path: `${OUT}/failed.png` }).catch(() => {});
} finally {
  await browser.close();
}
