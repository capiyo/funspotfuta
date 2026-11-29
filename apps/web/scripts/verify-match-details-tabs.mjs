import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const baseURL = process.env.VERIFY_BASE_URL || 'http://127.0.0.1:4173/';
const fixture = {
  _id: 'match-details-tabs-fixture',
  id: 'match-details-tabs-fixture',
  match_id: 'match-details-tabs-fixture',
  home_team: 'Arsenal',
  away_team: 'Chelsea',
  league: 'Premier League',
  channel_id: 'match-details-channel',
  date: new Date(Date.now() + 3600000).toISOString(),
  status: 'soon',
  is_live: false,
  home_score: null,
  away_score: null,
  votes: 1,
  voters: [],
  available_for_voting: true,
};
let statisticsReady = false;
const browser = await chromium.launch({ headless: true });

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const apiResponses = [];
  const pageErrors = [];
  page.on('response', response => {
    if (response.url().includes('/api/games')) apiResponses.push({ status: response.status(), url: response.url(), contentType: response.headers()['content-type'] ?? '' });
  });
  page.on('pageerror', error => pageErrors.push(error.message));
  // Seed the same encrypted IndexedDB session used by the application.
  // Legacy localStorage credentials are intentionally ignored and erased by
  // the auth migration, so they cannot authenticate this browser test.
  // Use a same-origin static asset so AuthProvider cannot race the session seed.
  await page.goto(new URL('/notification-url-normalizer.js', baseURL).toString(), { waitUntil: 'load', timeout: 45000 });
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('funspot-query-cache', 2);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains('persisted-clients')) database.createObjectStore('persisted-clients');
        if (!database.objectStoreNames.contains('encryption-keys')) database.createObjectStore('encryption-keys');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      for (const [keyId, value] of [
        ['FUNSPOT_AUTH_TOKEN', 'match-details-test-token'],
        ['FUNSPOT_AUTH_USER', JSON.stringify({ id: 'match-details-user', username: 'Match Details Tester' })],
      ]) {
        let key = await new Promise((resolve, reject) => {
          const request = db.transaction('encryption-keys', 'readonly').objectStore('encryption-keys').get(keyId);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        if (!key) {
          key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
          await new Promise((resolve, reject) => {
            const transaction = db.transaction('encryption-keys', 'readwrite');
            transaction.objectStore('encryption-keys').add(key, keyId);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
          });
        }
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv: iv.buffer },
          key,
          new TextEncoder().encode(value),
        );
        await new Promise((resolve, reject) => {
          const transaction = db.transaction('persisted-clients', 'readwrite');
          transaction.objectStore('persisted-clients').put({ iv, ciphertext }, keyId);
          transaction.oncomplete = resolve;
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error);
        });
      }
    } finally {
      db.close();
    }
  });
  await page.route(/\/api\/games(?:\/[^?]*)?(?:\?.*)?$/, route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify([fixture]),
  }));
  const channel = { id: 'match-details-channel', channel_id: 'match-details-channel', name: 'Premier League', members: [], member_count: 12, is_public: true, is_approved: true, is_active: true };
  await page.route('**/api/channels/all**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ channels: [channel] }),
  }));
  await page.route('**/api/channels/user/match-details-user', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ channels: [channel] }),
  }));
  await page.route(/\/api\/posts(?:\/[^?]*)?(?:\?.*)?$/, route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ posts: [], success: true, stats: {}, pagination: {} }),
  }));
  await page.route('**/api/votes/votes/user/match-details-user', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify([]),
  }));
  await page.route('**/api/actions/vote/fixture/**/voters', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify([]),
  }));
  await page.route('**/api/votes/votes/fixture/**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify([]),
  }));
  await page.route('**/api/channels/*/fixtures/*/unread/*', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ unread_count: 0 }),
  }));
  await page.route('https://clash-api-m5mr.onrender.com/api/games/*/lineups', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, data: {
      home_formation: '4-3-3',
      away_formation: '4-2-3-1',
      home_starting_xi: [],
      away_starting_xi: [],
      home_bench: [],
      away_bench: [],
    } }),
  }));
  await page.route('https://clash-api-m5mr.onrender.com/api/games/*/statistics/latest', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(statisticsReady
      ? { success: true, data: { ball_possession_home: 54, ball_possession_away: 46, total_shots_home: 5, total_shots_away: 3 } }
      : { success: true, data: { statistics: [] } }),
  }));
  await page.route('https://clash-api-m5mr.onrender.com/api/games/*/statistics', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, data: { statistics: [] } }),
  }));
  await page.route('**/.netlify/functions/team-crest**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify({ success: false, crestUrl: null }),
  }));

  await page.goto(baseURL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  try {
    await page.waitForSelector('.home-screen .match-card', { timeout: 45000 });
  } catch (error) {
    throw new Error(`Match card did not render. URL=${page.url()} API=${JSON.stringify(apiResponses)} PAGE_ERRORS=${JSON.stringify(pageErrors)} BODY=${(await page.locator('body').innerText().catch(() => '')).slice(0, 1000)}; ${error instanceof Error ? error.message : String(error)}`);
  }
  const openDetails = page.getByRole('button', { name: /Open match details:/ }).first();
  await openDetails.click();
  let dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible', timeout: 15000 });
  const dialogRadius = await dialog.evaluate((element) => getComputedStyle(element).borderRadius);
  assert(parseFloat(dialogRadius) >= 20, 'Match details modal corners are not rounded: ' + dialogRadius);
  assert.equal(await dialog.getByRole('button', { name: 'LINEUPS' }).count(), 0,
    'Lineups tab header stays hidden while statistics are unavailable');
  assert.equal(await dialog.getByRole('button', { name: 'STATS' }).count(), 0,
    'Stats tab must stay hidden until usable statistics exist');
  await dialog.getByText('4-3-3', { exact: true }).waitFor({ state: 'visible', timeout: 10000 });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 10000 });

  statisticsReady = true;
  await openDetails.click();
  dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible', timeout: 15000 });
  await dialog.getByRole('button', { name: 'LINEUPS' }).waitFor({ state: 'visible', timeout: 15000 });
  await dialog.getByRole('button', { name: 'STATS' }).waitFor({ state: 'visible', timeout: 15000 });

  await page.evaluate(() => {
    const area = document.querySelector('[role="dialog"] .no-scrollbar');
    if (!area) throw new Error('Match details swipe surface was not found');
    const start = new Touch({ identifier: 1, target: area, clientX: 280, clientY: 360 });
    const end = new Touch({ identifier: 1, target: area, clientX: 120, clientY: 360 });
    area.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [start], changedTouches: [start] }));
    area.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [end] }));
  });
  await dialog.getByText('Possession', { exact: true }).waitFor({ state: 'visible', timeout: 5000 });

  await page.evaluate(() => {
    const area = document.querySelector('[role="dialog"] .no-scrollbar');
    if (!area) throw new Error('Match details swipe surface was not found');
    const start = new Touch({ identifier: 2, target: area, clientX: 120, clientY: 360 });
    const end = new Touch({ identifier: 2, target: area, clientX: 280, clientY: 360 });
    area.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [start], changedTouches: [start] }));
    area.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [end] }));
  });
  await dialog.getByText('4-3-3', { exact: true }).waitFor({ state: 'visible', timeout: 5000 });
  console.log(JSON.stringify({ passed: true, noStatsShowsLineupsOnly: true, swipeToStats: true, swipeBackToLineups: true }));
  await context.close();
} finally {
  await browser.close();
}
