'use strict';
/**
 * 페이지에서 광고를 "관찰"만 합니다. 광고를 클릭하거나 링크를 따라가지 않습니다.
 *  - 광고 도메인으로 가는 네트워크 요청 집계
 *  - 광고 슬롯(DOM 요소) 위치/크기 + 요소 스크린샷
 *  - 광고 프레임 안의 링크에서 광고주 랜딩 URL 추출 (href 를 읽기만 함)
 */
const fs = require('node:fs');
const path = require('node:path');

const SLOT_SELECTORS = [
  'ins.adsbygoogle',
  '[id^="div-gpt-ad"]',
  'ins.kakao_ad_area',
  '[data-ad-slot]',
  '[data-ad-unit-path]',
  'iframe[id^="google_ads_iframe"]',
  'iframe[id^="aswift_"]',
];

const LANDING_PARAMS = ['adurl', 'url', 'u', 'dest', 'redirect', 'landing', 'lp'];

const trunc = (s, n = 300) => (s && s.length > n ? `${s.slice(0, n)}…` : s);

function loadAdPatterns(file) {
  if (!fs.existsSync(file)) throw new Error(`광고 도메인 목록 파일이 없습니다: ${file}`);
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const slash = l.indexOf('/');
      return slash === -1 ? { host: l, path: '' } : { host: l.slice(0, slash), path: l.slice(slash) };
    });
}

function createAdMatcher(patterns) {
  return {
    matches(rawUrl) {
      let u;
      try {
        u = new URL(rawUrl);
      } catch {
        return false;
      }
      const host = u.hostname.toLowerCase();
      return patterns.some(
        (p) => (host === p.host || host.endsWith(`.${p.host}`)) && (!p.path || u.pathname.startsWith(p.path))
      );
    },
  };
}

function extractLanding(href) {
  try {
    const u = new URL(href);
    for (const key of LANDING_PARAMS) {
      const v = u.searchParams.get(key);
      if (v && /^https?:\/\//i.test(v)) return v;
    }
  } catch {
    /* 무시 */
  }
  return href;
}

async function autoScroll(page) {
  // 지연 로딩(lazy-load) 광고를 불러오기 위해 천천히 끝까지 내렸다가 다시 올립니다.
  await page
    .evaluate(async () => {
      const delay = (ms) => new Promise((r) => setTimeout(r, ms));
      const step = Math.max(200, Math.floor(window.innerHeight * 0.8));
      let y = 0;
      for (let i = 0; i < 60; i++) {
        y += step;
        window.scrollTo(0, y);
        await delay(350);
        if (y >= document.documentElement.scrollHeight) break;
      }
      window.scrollTo(0, 0);
      await delay(300);
    })
    .catch(() => {});
}

async function findAdSlots(page, adMatcher, { outDir, prefix, maxShots }) {
  const handles = [];
  for (const sel of SLOT_SELECTORS) handles.push(...(await page.$$(sel).catch(() => [])));
  for (const h of await page.$$('iframe').catch(() => [])) {
    const src = await h.getAttribute('src').catch(() => null);
    if (!src) continue;
    let abs;
    try {
      abs = new URL(src, page.url()).href;
    } catch {
      continue;
    }
    if (adMatcher.matches(abs)) handles.push(h);
  }

  const slots = [];
  let shots = 0;
  for (const h of handles) {
    const id = String(slots.length + 1);
    // 이미 잡은 요소이거나, 이미 잡은 광고 컨테이너 안에 있는 요소는 건너뜀
    const info = await h
      .evaluate((el, slotId) => {
        if (el.closest('[data-admon-id]')) return null;
        el.setAttribute('data-admon-id', slotId);
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          className: typeof el.className === 'string' ? el.className.slice(0, 120) || null : null,
          src: el.getAttribute('src') || el.getAttribute('data-src') || null,
          adSlot: el.getAttribute('data-ad-slot') || el.getAttribute('data-ad-unit-path') || null,
          x: Math.round(r.left + window.scrollX),
          y: Math.round(r.top + window.scrollY),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      }, id)
      .catch(() => null);
    if (!info) continue;
    info.src = trunc(info.src);
    info.visible = info.width >= 10 && info.height >= 10;
    if (info.visible && shots < maxShots) {
      const file = `${prefix}-ad-${id}.png`;
      try {
        await h.screenshot({ path: path.join(outDir, file), timeout: 10000 });
        info.screenshot = file;
        shots++;
      } catch {
        /* 화면 밖/분리된 요소는 스크린샷 생략 */
      }
    }
    slots.push(info);
  }
  return slots;
}

async function collectAdFrames(page, adMatcher, limit = 50) {
  const out = [];
  for (const frame of page.frames()) {
    if (out.length >= limit) break;
    if (frame === page.mainFrame()) continue;
    const frameUrl = frame.url();
    if (!adMatcher.matches(frameUrl)) continue;
    const hrefs = await frame
      .$$eval('a[href]', (as) => as.slice(0, 30).map((a) => a.href))
      .catch(() => []);
    const landings = [...new Set(hrefs.filter((h) => /^https?:/i.test(h)).map(extractLanding))]
      .slice(0, 10)
      .map((u) => trunc(u));
    out.push({ frameUrl: trunc(frameUrl), landings });
  }
  return out;
}

module.exports = { loadAdPatterns, createAdMatcher, autoScroll, findAdSlots, collectAdFrames, trunc };
