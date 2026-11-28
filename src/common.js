'use strict';
/**
 * 자동 모니터링(monitor.js)과 수동 브라우저(open-browser.js)가 함께 쓰는 코드.
 *  - 옵션 처리, URL/상태 파일 읽기
 *  - "새 IP + 새 브라우저 정보 + 빈 쿠키" 세션 열기 (openFreshSession)
 *  - 쿠키를 직전 실행과 비교 (summarizeCookies)
 * 두 모드는 같은 상태 파일(.state/last-run.json)을 쓰므로, 어느 모드로 실행하든 "직전 실행"과 다르게 열립니다.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright');

const { generateProfile } = require('./fingerprint');
const { toPlaywrightProxy, pickProxy } = require('./proxy');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  urlsFile: path.join(ROOT, 'config/urls.txt'),
  proxiesFile: path.join(ROOT, 'config/proxies.txt'),
  stateFile: path.join(ROOT, '.state/last-run.json'),
  outDir: path.join(ROOT, 'output'),
  device: 'any',
  locale: 'ko-KR',
  timezone: 'Asia/Seoul',
  ipCheckUrl: 'https://api.ipify.org?format=json',
  maxProxyAttempts: 5,
  requireProxy: false,
  headed: false,
  chromiumPath: process.env.CHROMIUM_PATH || undefined,
};

const COMMON_VALUES = {
  '--device': 'device',
  '--locale': 'locale',
  '--timezone': 'timezone',
  '--urls': 'urlsFile',
  '--proxies': 'proxiesFile',
  '--state': 'stateFile',
  '--out': 'outDir',
  '--ip-check-url': 'ipCheckUrl',
  '--max-proxy-attempts': 'maxProxyAttempts',
  '--chromium-path': 'chromiumPath',
};
const COMMON_FLAGS = { '--require-proxy': 'requireProxy' };
const PATH_KEYS = new Set(['urlsFile', 'proxiesFile', 'stateFile', 'outDir', 'adDomainsFile', 'chromiumPath']);

const log = (...a) => console.log(...a);
const warn = (...a) => console.warn(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const firstLine = (e) => String((e && e.message) || e).split('\n')[0];

// ---------------------------------------------------------------- 옵션 / 파일

/**
 * @param {string[]} argv
 * @param {{defaults?:object, values?:object, flags?:object, ints?:string[]}} spec  모드별 추가 옵션
 */
function parseArgs(argv, { defaults = {}, values = {}, flags = {}, ints = [] } = {}) {
  const o = { ...DEFAULTS, ...defaults, urls: [] };
  const valueMap = { ...COMMON_VALUES, ...values };
  const flagMap = { ...COMMON_FLAGS, ...flags };
  const intKeys = new Set(['maxProxyAttempts', ...ints]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') o.help = true;
    else if (flagMap[arg]) o[flagMap[arg]] = true;
    else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      const key = valueMap[name];
      if (!key) throw new Error(`알 수 없는 옵션: ${name} (--help 참고)`);
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === '') throw new Error(`${name} 에 값이 필요합니다`);
      if (intKeys.has(key)) {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0) throw new Error(`${name} 는 0 이상의 정수여야 합니다: ${value}`);
        o[key] = n;
      } else {
        o[key] = PATH_KEYS.has(key) ? path.resolve(value) : value;
      }
    } else {
      o.urls.push(arg);
    }
  }
  if (!['any', 'desktop', 'mobile'].includes(o.device)) throw new Error(`--device 는 any|desktop|mobile 중 하나: ${o.device}`);
  if (o.maxProxyAttempts < 1) o.maxProxyAttempts = 1;
  return o;
}

/** 명령행 URL 이 있으면 그것을, 없으면 URL 목록 파일을 읽습니다. */
function loadUrls(o) {
  let urls = o.urls;
  if (!urls.length && fs.existsSync(o.urlsFile)) {
    urls = fs
      .readFileSync(o.urlsFile, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  }
  for (const u of urls) {
    let ok = false;
    try {
      ok = ['http:', 'https:'].includes(new URL(u).protocol);
    } catch {
      /* 아래에서 처리 */
    }
    if (!ok) throw new Error(`잘못된 URL: ${u}`);
  }
  return urls;
}

/** 프록시 설정 상태를 안내하고, --require-proxy 인데 없으면 중단합니다. */
function checkProxySetup(proxies, o) {
  if (!proxies.length) {
    if (o.requireProxy) throw new Error(`프록시가 없습니다 (${o.proxiesFile}). --require-proxy 때문에 중단합니다.`);
    warn('[경고] 프록시 목록이 없어 IP 는 바뀌지 않습니다. 쿠키와 브라우저 정보만 매번 새로 바뀝니다.');
    warn(`       IP 도 바꾸려면 config/proxies.example.txt 를 참고해 ${o.proxiesFile} 를 만드세요.`);
  } else if (proxies.length === 1) {
    warn('[안내] 프록시가 1개입니다. 회전형(rotating) 게이트웨이가 아니면 IP 가 같을 수 있습니다.');
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function appendHistory(outDir, entry) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.appendFileSync(path.join(outDir, 'history.jsonl'), JSON.stringify(entry) + '\n');
}

function makeRunId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-` +
    crypto.randomBytes(2).toString('hex')
  );
}

function displayPath(p) {
  const rel = path.relative(process.cwd(), p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p;
}

// ---------------------------------------------------------------- 세션

async function checkExitIp(context, url) {
  const page = await context.newPage();
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    if (!resp || !resp.ok()) throw new Error(`IP 확인 응답 오류 (HTTP ${resp ? resp.status() : '없음'})`);
    const text = (await resp.text()).trim();
    try {
      const j = JSON.parse(text);
      return String(j.ip || j.query || j.origin || text).trim();
    } catch {
      return text.slice(0, 64);
    }
  } finally {
    await page.close().catch(() => {});
  }
}

/** 창을 띄우는 모드에서 실제 모니터의 사용 가능 영역을 잽니다 (프로필 창이 화면 밖으로 넘치지 않게). */
async function measureScreen(browser) {
  const ctx = await browser.newContext({ viewport: null });
  try {
    const page = await ctx.newPage();
    return await page.evaluate(() => ({ width: screen.availWidth, height: screen.availHeight }));
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * 새 IP + 새 브라우저 프로필 + 빈 쿠키 저장소를 가진 세션을 엽니다.
 * - 프록시: 직전 실행에 쓴 것을 피해서 무작위 선택, 출구 IP 를 실제로 확인
 * - 연결 실패 또는 출구 IP 가 직전 실행과 같으면 다른 프록시로 재시도
 * - 브라우저는 매번 새 임시 프로필로 뜨고, 종료하면 그 프로필은 통째로 삭제됩니다
 */
async function openFreshSession(o, proxies, prev, { track = () => {}, fitToScreen = false } = {}) {
  const triedKeys = new Set();
  const attempts = proxies.length ? Math.min(proxies.length, o.maxProxyAttempts) : 1;
  const errors = [];

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const proxy = proxies.length ? pickProxy(proxies, { triedKeys, lastKey: prev && prev.proxyKey }) : null;
    if (proxies.length && !proxy) break;
    if (proxy) triedKeys.add(proxy.key);

    let browser;
    try {
      browser = await chromium.launch({
        headless: !o.headed,
        proxy: toPlaywrightProxy(proxy),
        executablePath: o.chromiumPath,
      });
      track(browser);

      const fit = fitToScreen && o.headed ? await measureScreen(browser).catch(() => null) : null;
      const profile = generateProfile({
        engineVersion: browser.version(),
        device: o.device,
        locale: o.locale,
        timezoneId: o.timezone,
        avoidKey: prev && prev.profileKey,
        fit,
      });
      // storageState 를 주지 않으므로 쿠키/localStorage/캐시가 모두 빈 상태로 시작
      const context = await browser.newContext(profile.contextOptions);

      let ip = null;
      if (o.ipCheckUrl !== 'none') {
        try {
          ip = await checkExitIp(context, o.ipCheckUrl);
        } catch (e) {
          if (proxy) throw new Error(`프록시 연결/IP 확인 실패: ${firstLine(e)}`);
          warn(`[경고] 출구 IP 확인 실패 (계속 진행): ${firstLine(e)}`);
        }
        const moreLeft = proxies.length > 0 && attempt < attempts && triedKeys.size < proxies.length;
        if (ip && prev && prev.ip === ip && moreLeft) {
          throw new Error(`출구 IP(${ip})가 직전 실행과 같음`);
        }
      }

      // IP 확인 페이지에서 받은 쿠키가 있으면 지우고, 빈 상태인지 확인
      await context.clearCookies();
      const leftover = await context.cookies();
      if (leftover.length) throw new Error('새 세션의 쿠키 저장소가 비어 있지 않습니다');

      return { browser, context, profile, proxy, ip, attempts: attempt };
    } catch (e) {
      const msg = `${proxy ? proxy.label : '직접 연결'} → ${firstLine(e)}`;
      errors.push(msg);
      warn(`[재시도] ${msg}`);
      if (browser) await browser.close().catch(() => {});
      track(null);
    }
  }
  throw new Error(`사용 가능한 세션을 열지 못했습니다:\n  - ${errors.join('\n  - ')}`);
}

/** 세션 정보를 콘솔에 출력 */
function printIdentity({ ip, proxy, profile }, prev) {
  const ipChanged = ip && prev && prev.ip ? ip !== prev.ip : null;
  log(`IP        : ${ip || '(확인 안 함)'}${prev && prev.ip ? `  (직전: ${prev.ip} → ${ipChanged ? '변경됨' : '같음!'})` : ''}`);
  log(`프록시    : ${proxy ? proxy.label : '없음 (직접 연결)'}`);
  log(`브라우저  : ${profile.summary}`);
  log(`UA        : ${profile.userAgent}`);
  return ipChanged;
}

/** 다음 실행이 "이번과 다르게" 열리도록 이번 세션 정보를 저장 */
function saveState(o, { runId, ip, proxy, profile, cookieKeys }) {
  writeJson(o.stateFile, {
    runId,
    time: new Date().toISOString(),
    ip,
    proxyKey: proxy ? proxy.key : null,
    profileKey: profile.key,
    cookieKeys,
  });
}

// ---------------------------------------------------------------- 쿠키

function summarizeCookies(cookies, prevCookieKeys) {
  const prevSet = new Set(prevCookieKeys || []);
  const list = cookies.map((c) => {
    const valueHash = sha(c.value).slice(0, 12);
    return {
      domain: c.domain,
      name: c.name,
      valuePreview: c.value.length > 16 ? `${c.value.slice(0, 16)}…` : c.value,
      valueHash,
      // 8자 이상 값은 식별자(사용자 ID 등)로 간주. "1", "true" 같은 고정값은 비교에서 제외
      identifier: c.value.length >= 8,
      key: `${c.domain}|${c.name}|${valueHash}`,
    };
  });
  const identifiers = list.filter((c) => c.identifier);
  const same = identifiers.filter((c) => prevSet.has(c.key));
  const byDomain = {};
  for (const c of list) byDomain[c.domain] = (byDomain[c.domain] || 0) + 1;
  return {
    total: list.length,
    identifierCount: identifiers.length,
    sameAsLastRunCount: prevCookieKeys ? same.length : null,
    sameAsLastRun: same.map(({ domain, name }) => ({ domain, name })),
    byDomain,
    list: list.map(({ key, ...rest }) => rest),
    _keys: identifiers.map((c) => c.key),
  };
}

function cookieLine(cookies) {
  return (
    `${cookies.total}개 (식별자형 ${cookies.identifierCount}개` +
    (cookies.sameAsLastRunCount === null ? ', 첫 실행)' : `, 직전 실행과 같은 값 ${cookies.sameAsLastRunCount}개)`)
  );
}

module.exports = {
  ROOT,
  log,
  warn,
  sleep,
  sha,
  firstLine,
  parseArgs,
  loadUrls,
  checkProxySetup,
  readJson,
  writeJson,
  appendHistory,
  makeRunId,
  displayPath,
  checkExitIp,
  openFreshSession,
  printIdentity,
  saveState,
  summarizeCookies,
  cookieLine,
};
