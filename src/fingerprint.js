'use strict';
/**
 * 실행마다 새 브라우저 프로필(UA, OS, 화면, 픽셀 비율, 모바일 여부, 언어, 시간대)을 만듭니다.
 *
 * - 항목을 따로따로 무작위로 뽑지 않고, 실제로 존재하는 조합(예: macOS + 레티나 2x,
 *   안드로이드 + 터치 + 모바일 뷰포트)으로 묶어서 고릅니다.
 * - Chrome 버전은 실제로 구동하는 Chromium 엔진 버전을 기준으로 0~2 단계 이전 버전 중에서
 *   고르므로 UA와 실제 엔진 기능이 크게 어긋나지 않습니다.
 * - 직전 실행과 같은 프로필이 나오면 다시 뽑습니다.
 */
const crypto = require('node:crypto');

const randInt = (min, max) => crypto.randomInt(min, max + 1); // 양끝 포함
const pick = (arr) => arr[crypto.randomInt(arr.length)];

function weighted(items) {
  const total = items.reduce((sum, it) => sum + it.weight, 0);
  let r = crypto.randomInt(total);
  for (const it of items) {
    r -= it.weight;
    if (r < 0) return it;
  }
  return items[items.length - 1];
}

// 화면 크기는 CSS 픽셀 기준, dpr = devicePixelRatio
const DESKTOP_OS = [
  {
    os: 'Windows',
    weight: 70,
    uaToken: 'Windows NT 10.0; Win64; x64',
    chromeUiHeight: [110, 140], // 작업표시줄 + 탭/주소창 높이
    screens: [
      { width: 1920, height: 1080, dpr: 1 },
      { width: 1536, height: 864, dpr: 1.25 },
      { width: 1366, height: 768, dpr: 1 },
      { width: 1280, height: 720, dpr: 1.5 },
      { width: 1600, height: 900, dpr: 1 },
      { width: 2560, height: 1440, dpr: 1 },
    ],
    browsers: [
      { name: 'Chrome', weight: 75 },
      { name: 'Edge', weight: 25 },
    ],
  },
  {
    os: 'macOS',
    weight: 25,
    uaToken: 'Macintosh; Intel Mac OS X 10_15_7',
    chromeUiHeight: [100, 130],
    screens: [
      { width: 1440, height: 900, dpr: 2 },
      { width: 1512, height: 982, dpr: 2 },
      { width: 1728, height: 1117, dpr: 2 },
      { width: 1680, height: 1050, dpr: 2 },
      { width: 1920, height: 1080, dpr: 1 },
    ],
    browsers: [
      { name: 'Chrome', weight: 85 },
      { name: 'Edge', weight: 15 },
    ],
  },
  {
    os: 'Linux',
    weight: 5,
    uaToken: 'X11; Linux x86_64',
    chromeUiHeight: [90, 120],
    screens: [
      { width: 1920, height: 1080, dpr: 1 },
      { width: 1366, height: 768, dpr: 1 },
    ],
    browsers: [{ name: 'Chrome', weight: 100 }],
  },
];

// 안드로이드 Chrome. (Chrome의 축약 UA는 기기 모델을 "K"로 고정하므로 모델명은 넣지 않습니다.)
const MOBILE_SCREENS = [
  { width: 360, height: 780, dpr: 3 },
  { width: 360, height: 800, dpr: 3 },
  { width: 384, height: 854, dpr: 2.8125 },
  { width: 393, height: 873, dpr: 2.75 },
  { width: 412, height: 892, dpr: 2.625 },
  { width: 412, height: 915, dpr: 2.625 },
];

function engineMajor(engineVersion) {
  const major = parseInt(String(engineVersion || '').split('.')[0], 10);
  return Number.isFinite(major) && major > 0 ? major : null;
}

function desktopUA(osDef, browser, major) {
  const base =
    `Mozilla/5.0 (${osDef.uaToken}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
    `Chrome/${major}.0.0.0 Safari/537.36`;
  return browser === 'Edge' ? `${base} Edg/${major}.0.0.0` : base;
}

function mobileUA(major) {
  return (
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    `Chrome/${major}.0.0.0 Mobile Safari/537.36`
  );
}

// 창을 띄우는 모드에서 브라우저 창 테두리/탭/주소창이 차지하는 크기 (Playwright 기준)
const WINDOW_INSETS = { width: 16, height: 88 };

/** fit(실제 모니터의 사용 가능 영역)이 있으면 창이 화면 밖으로 넘치지 않게 뷰포트를 줄입니다. */
function fitViewport(viewport, fit) {
  if (!fit) return viewport;
  return {
    width: Math.max(320, Math.min(viewport.width, fit.width - WINDOW_INSETS.width)),
    height: Math.max(400, Math.min(viewport.height, fit.height - WINDOW_INSETS.height)),
  };
}

function buildOnce({ engineVersion, device, locale, timezoneId, fit }) {
  const realMajor = engineMajor(engineVersion);
  if (!realMajor) throw new Error(`브라우저 엔진 버전을 알 수 없습니다: ${engineVersion}`);
  const major = realMajor - randInt(0, 2);

  const isMobile = device === 'mobile' || (device === 'any' && crypto.randomInt(100) < 40);
  const colorScheme = crypto.randomInt(100) < 80 ? 'light' : 'dark';

  let profile;
  if (isMobile) {
    const screen = pick(MOBILE_SCREENS);
    const viewport = fitViewport({ width: screen.width, height: screen.height - randInt(80, 130) }, fit);
    profile = {
      deviceType: 'mobile',
      os: 'Android',
      browser: 'Chrome',
      browserMajor: major,
      userAgent: mobileUA(major),
      contextOptions: {
        userAgent: mobileUA(major),
        viewport,
        screen: { width: screen.width, height: screen.height },
        deviceScaleFactor: screen.dpr,
        isMobile: true,
        hasTouch: true,
      },
    };
  } else {
    const osDef = weighted(DESKTOP_OS);
    const browser = weighted(osDef.browsers).name;
    const screen = pick(osDef.screens);
    const viewport = fitViewport(
      {
        width: screen.width,
        height: screen.height - randInt(osDef.chromeUiHeight[0], osDef.chromeUiHeight[1]),
      },
      fit
    );
    const ua = desktopUA(osDef, browser, major);
    profile = {
      deviceType: 'desktop',
      os: osDef.os,
      browser,
      browserMajor: major,
      userAgent: ua,
      contextOptions: {
        userAgent: ua,
        viewport,
        screen: { width: screen.width, height: screen.height },
        deviceScaleFactor: screen.dpr,
        isMobile: false,
        hasTouch: false,
      },
    };
  }

  Object.assign(profile.contextOptions, { locale, timezoneId, colorScheme });

  const o = profile.contextOptions;
  profile.summary =
    `${profile.os} / ${profile.browser} ${major} / ` +
    `${o.viewport.width}x${o.viewport.height} @${o.deviceScaleFactor}x / ${colorScheme}`;
  profile.key = crypto
    .createHash('sha256')
    .update(JSON.stringify([o.userAgent, o.viewport, o.screen, o.deviceScaleFactor, o.isMobile, colorScheme]))
    .digest('hex')
    .slice(0, 16);
  return profile;
}

/**
 * @param {object} p
 * @param {string} p.engineVersion  browser.version() 값 (예: "149.0.7800.0")
 * @param {'any'|'desktop'|'mobile'} [p.device]
 * @param {string} [p.locale]
 * @param {string} [p.timezoneId]
 * @param {string} [p.avoidKey]     직전 실행 프로필 key (같은 프로필이면 다시 뽑음)
 * @param {{width:number,height:number}} [p.fit]  실제 모니터의 사용 가능 영역 (창 띄우는 모드)
 */
function generateProfile({ engineVersion, device = 'any', locale = 'ko-KR', timezoneId = 'Asia/Seoul', avoidKey, fit } = {}) {
  let profile;
  for (let i = 0; i < 30; i++) {
    profile = buildOnce({ engineVersion, device, locale, timezoneId, fit });
    if (profile.key !== avoidKey) return profile;
  }
  return profile;
}

module.exports = { generateProfile };
