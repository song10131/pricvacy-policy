#!/usr/bin/env node
'use strict';
/**
 * 광고 모니터링 실행기
 *
 * 한 번 "실행(run)"할 때마다:
 *   1) IP      : 프록시 목록에서 직전 실행과 다른 프록시를 골라 실제 출구 IP 를 확인
 *                (연결 실패 또는 직전 IP 와 같으면 다른 프록시로 재시도)
 *   2) 쿠키    : 저장된 상태가 전혀 없는 새 브라우저 프로필로 시작 → 사이트/광고망이 새 쿠키를 발급
 *                (직전 실행의 쿠키 값과 비교해 리포트에 기록)
 *   3) 브라우저: UA·OS·화면·픽셀비율·모바일 여부를 새로 생성 (직전과 같은 조합이면 다시 생성)
 * 그 상태로 대상 페이지를 열어 광고 요청/슬롯/프레임/랜딩 URL 을 기록하고 스크린샷을 남깁니다.
 * 광고는 클릭하지 않습니다.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright');

const { generateProfile } = require('./fingerprint');
const { loadProxies, toPlaywrightProxy, pickProxy } = require('./proxy');
const { loadAdPatterns, createAdMatcher, autoScroll, findAdSlots, collectAdFrames, trunc } = require('./adDetect');

const ROOT = path.resolve(__dirname, '..');

const HELP = `
사용법: node src/monitor.js [옵션] [URL ...]

URL 을 주지 않으면 config/urls.txt 의 URL 을 사용합니다.

옵션:
  --runs <n>               서로 다른 IP/쿠키/브라우저로 n 번 실행 (기본 1)
  --interval <초>          실행 사이 대기 시간 (기본 0)
  --device <any|desktop|mobile>   생성할 기기 종류 (기본 any: 데스크톱 60% / 모바일 40%)
  --locale <값>            브라우저 언어 (기본 ko-KR)
  --timezone <값>          시간대 (기본 Asia/Seoul) - 프록시 지역과 맞추는 것을 권장
  --wait <ms>              스크롤 후 광고 로딩 대기 시간 (기본 5000)
  --urls <파일>            URL 목록 파일 (기본 config/urls.txt)
  --proxies <파일>         프록시 목록 파일 (기본 config/proxies.txt)
  --ad-domains <파일>      광고 도메인 목록 파일 (기본 config/ad-domains.txt)
  --out <폴더>             결과 저장 폴더 (기본 output)
  --state <파일>           직전 실행 정보 파일 (기본 .state/last-run.json)
  --ip-check-url <URL|none>  출구 IP 확인 주소 (기본 https://api.ipify.org?format=json)
  --max-proxy-attempts <n> 프록시 재시도 최대 횟수 (기본 5)
  --max-ad-shots <n>       페이지당 광고 요소 스크린샷 최대 개수 (기본 20)
  --require-proxy          프록시가 없으면 실행하지 않음 (IP 변경을 반드시 보장하고 싶을 때)
  --headed                 브라우저 창을 띄워서 실행
  --chromium-path <경로>   사용할 Chromium 실행 파일 (환경변수 CHROMIUM_PATH 도 가능)
  -h, --help               도움말
`;

// ---------------------------------------------------------------- 옵션

function parseArgs(argv) {
  const o = {
    urlsFile: path.join(ROOT, 'config/urls.txt'),
    proxiesFile: path.join(ROOT, 'config/proxies.txt'),
    adDomainsFile: path.join(ROOT, 'config/ad-domains.txt'),
    outDir: path.join(ROOT, 'output'),
    stateFile: path.join(ROOT, '.state/last-run.json'),
    runs: 1,
    interval: 0,
    device: 'any',
    locale: 'ko-KR',
    timezone: 'Asia/Seoul',
    waitMs: 5000,
    ipCheckUrl: 'https://api.ipify.org?format=json',
    maxProxyAttempts: 5,
    maxAdShots: 20,
    requireProxy: false,
    headed: false,
    chromiumPath: process.env.CHROMIUM_PATH || undefined,
    urls: [],
  };
  const valueOpts = {
    '--runs': 'runs',
    '--interval': 'interval',
    '--device': 'device',
    '--locale': 'locale',
    '--timezone': 'timezone',
    '--wait': 'waitMs',
    '--urls': 'urlsFile',
    '--proxies': 'proxiesFile',
    '--ad-domains': 'adDomainsFile',
    '--out': 'outDir',
    '--state': 'stateFile',
    '--ip-check-url': 'ipCheckUrl',
    '--max-proxy-attempts': 'maxProxyAttempts',
    '--max-ad-shots': 'maxAdShots',
    '--chromium-path': 'chromiumPath',
  };
  const pathOpts = new Set(['urlsFile', 'proxiesFile', 'adDomainsFile', 'outDir', 'stateFile', 'chromiumPath']);
  const intOpts = new Set(['runs', 'interval', 'waitMs', 'maxProxyAttempts', 'maxAdShots']);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') o.help = true;
    else if (arg === '--headed') o.headed = true;
    else if (arg === '--require-proxy') o.requireProxy = true;
    else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      const key = valueOpts[name];
      if (!key) throw new Error(`알 수 없는 옵션: ${name} (--help 참고)`);
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === '') throw new Error(`${name} 에 값이 필요합니다`);
      if (intOpts.has(key)) {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0) throw new Error(`${name} 는 0 이상의 정수여야 합니다: ${value}`);
        o[key] = n;
      } else {
        o[key] = pathOpts.has(key) ? path.resolve(value) : value;
      }
    } else {
      o.urls.push(arg);
    }
  }
  if (!['any', 'desktop', 'mobile'].includes(o.device)) throw new Error(`--device 는 any|desktop|mobile 중 하나: ${o.device}`);
  if (o.runs < 1) throw new Error('--runs 는 1 이상이어야 합니다');
  if (o.maxProxyAttempts < 1) o.maxProxyAttempts = 1;
  return o;
}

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

// ---------------------------------------------------------------- 상태/유틸

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const warn = (...a) => console.warn(...a);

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

const firstLine = (e) => String((e && e.message) || e).split('\n')[0];

// ---------------------------------------------------------------- IP / 세션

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

/**
 * 새 IP + 새 브라우저 프로필 + 빈 쿠키 저장소를 가진 세션을 엽니다.
 */
async function openFreshSession(o, proxies, prev, track) {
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

      const profile = generateProfile({
        engineVersion: browser.version(),
        device: o.device,
        locale: o.locale,
        timezoneId: o.timezone,
        avoidKey: prev && prev.profileKey,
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

// ---------------------------------------------------------------- 페이지 모니터링

async function monitorUrl(context, url, { index, runDir, o, adMatcher }) {
  const page = await context.newPage();
  const prefix = `page-${index}`;
  const adRequests = [];
  page.on('request', (req) => {
    const u = req.url();
    if (adMatcher.matches(u)) adRequests.push({ url: u, type: req.resourceType() });
  });

  const result = { url, ok: false };
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    result.status = resp ? resp.status() : null;
    await page.waitForLoadState('load', { timeout: 20000 }).catch(() => {});
    await autoScroll(page);
    await page.waitForTimeout(o.waitMs);

    result.finalUrl = page.url();
    result.title = await page.title().catch(() => '');
    result.adSlots = await findAdSlots(page, adMatcher, { outDir: runDir, prefix, maxShots: o.maxAdShots });
    result.adFrames = await collectAdFrames(page, adMatcher);
    result.ok = true;
  } catch (e) {
    result.error = firstLine(e);
  } finally {
    try {
      await page.screenshot({ path: path.join(runDir, `${prefix}.png`), fullPage: true, timeout: 30000 });
      result.screenshot = `${prefix}.png`;
    } catch {
      /* 스크린샷 실패는 무시 */
    }
    const hosts = {};
    for (const r of adRequests) {
      const h = new URL(r.url).hostname;
      hosts[h] = (hosts[h] || 0) + 1;
    }
    result.adRequestCount = adRequests.length;
    result.adHosts = Object.fromEntries(Object.entries(hosts).sort((a, b) => b[1] - a[1]));
    result.adRequestSamples = adRequests.slice(0, 20).map((r) => ({ type: r.type, url: trunc(r.url, 200) }));
    await page.close().catch(() => {});
  }
  return result;
}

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

// ---------------------------------------------------------------- 실행 1회

async function runOnce(n, o, ctx) {
  const { urls, proxies, adMatcher, track } = ctx;
  const prev = readJson(o.stateFile);
  const runId = makeRunId();
  const runDir = path.join(o.outDir, runId);
  const startedAt = new Date().toISOString();

  log(`\n=== 실행 #${n}  (${runId}) ===`);
  const session = await openFreshSession(o, proxies, prev, track);
  const { browser, context, profile, proxy, ip } = session;
  fs.mkdirSync(runDir, { recursive: true });

  const ipChanged = ip && prev && prev.ip ? ip !== prev.ip : null;
  log(`IP        : ${ip || '(확인 안 함)'}${prev && prev.ip ? `  (직전: ${prev.ip} → ${ipChanged ? '변경됨' : '같음!'})` : ''}`);
  log(`프록시    : ${proxy ? proxy.label : '없음 (직접 연결)'}`);
  log(`브라우저  : ${profile.summary}`);
  log(`UA        : ${profile.userAgent}`);

  const pages = [];
  let cookies;
  try {
    for (let i = 0; i < urls.length; i++) {
      log(`페이지    : ${urls[i]} ...`);
      const r = await monitorUrl(context, urls[i], { index: i + 1, runDir, o, adMatcher });
      pages.push(r);
      log(
        r.ok
          ? `            → 광고요청 ${r.adRequestCount}건, 광고슬롯 ${r.adSlots.length}개, 광고프레임 ${r.adFrames.length}개`
          : `            → 실패: ${r.error}`
      );
    }
    cookies = summarizeCookies(await context.cookies(), prev && prev.cookieKeys);
  } finally {
    await browser.close().catch(() => {});
    track(null);
  }

  log(
    `쿠키      : ${cookies.total}개 (식별자형 ${cookies.identifierCount}개` +
      (cookies.sameAsLastRunCount === null ? ', 첫 실행)' : `, 직전 실행과 같은 값 ${cookies.sameAsLastRunCount}개)`)
  );

  const { _keys: cookieKeys, ...cookieReport } = cookies;
  const report = {
    runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    identity: {
      ip,
      previousIp: (prev && prev.ip) || null,
      ipChangedFromLastRun: ipChanged,
      proxy: proxy ? proxy.label : null,
      proxyAttempts: session.attempts,
      profile: {
        summary: profile.summary,
        deviceType: profile.deviceType,
        os: profile.os,
        browser: profile.browser,
        browserMajor: profile.browserMajor,
        userAgent: profile.userAgent,
        ...profile.contextOptions,
      },
      profileChangedFromLastRun: prev && prev.profileKey ? prev.profileKey !== profile.key : null,
    },
    pages,
    cookies: cookieReport,
  };
  writeJson(path.join(runDir, 'report.json'), report);

  writeJson(o.stateFile, {
    runId,
    time: report.finishedAt,
    ip,
    proxyKey: proxy ? proxy.key : null,
    profileKey: profile.key,
    cookieKeys,
  });

  fs.appendFileSync(
    path.join(o.outDir, 'history.jsonl'),
    JSON.stringify({
      runId,
      time: report.finishedAt,
      ip,
      proxy: report.identity.proxy,
      browser: profile.summary,
      cookies: cookies.total,
      cookiesSameAsLastRun: cookies.sameAsLastRunCount,
      pages: pages.map((p) => ({ url: p.url, ok: p.ok, adRequests: p.adRequestCount, adSlots: (p.adSlots || []).length })),
    }) + '\n'
  );

  log(`결과      : ${displayPath(path.join(runDir, 'report.json'))}`);
  return report;
}

// ---------------------------------------------------------------- main

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    log(HELP);
    return;
  }

  const urls = loadUrls(o);
  if (!urls.length) throw new Error(`모니터링할 URL 이 없습니다. 명령행에 URL 을 주거나 ${o.urlsFile} 에 적어 주세요.`);

  const proxies = loadProxies(o.proxiesFile, warn);
  if (!proxies.length) {
    if (o.requireProxy) throw new Error(`프록시가 없습니다 (${o.proxiesFile}). --require-proxy 때문에 중단합니다.`);
    warn('[경고] 프록시 목록이 없어 IP 는 바뀌지 않습니다. 쿠키와 브라우저 정보만 매번 새로 바뀝니다.');
    warn(`       IP 도 바꾸려면 config/proxies.example.txt 를 참고해 ${o.proxiesFile} 를 만드세요.`);
  } else if (proxies.length === 1) {
    warn('[안내] 프록시가 1개입니다. 회전형(rotating) 게이트웨이가 아니면 IP 가 같을 수 있습니다.');
  }

  const adMatcher = createAdMatcher(loadAdPatterns(o.adDomainsFile));
  fs.mkdirSync(o.outDir, { recursive: true });

  let current = null;
  const track = (b) => {
    current = b;
  };
  process.once('SIGINT', async () => {
    warn('\n중단합니다...');
    if (current) await current.close().catch(() => {});
    process.exit(130);
  });

  let failed = 0;
  for (let n = 1; n <= o.runs; n++) {
    try {
      await runOnce(n, o, { urls, proxies, adMatcher, track });
    } catch (e) {
      failed++;
      warn(`[실패] 실행 #${n}: ${e.message}`);
    }
    if (n < o.runs && o.interval > 0) {
      log(`\n${o.interval}초 대기...`);
      await sleep(o.interval * 1000);
    }
  }
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[오류] ${e.message}`);
    process.exit(1);
  });
}

module.exports = { parseArgs, summarizeCookies };
