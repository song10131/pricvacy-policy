#!/usr/bin/env node
'use strict';
/**
 * 자동 광고 모니터링 실행기 (창 없이 백그라운드로 페이지를 돌며 광고를 기록)
 * 직접 눈으로 보며 모니터링하려면 open-browser.js (수동 모드)를 쓰세요.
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

const { prepareIpChange, renewIpWithPhone, loadRecentIps, describeIpMethod } = require('./ipchange');
const { loadAdPatterns, createAdMatcher, autoScroll, findAdSlots, collectAdFrames, trunc } = require('./adDetect');
const {
  ROOT,
  log,
  warn,
  sleep,
  firstLine,
  parseArgs,
  loadUrls,
  readJson,
  writeJson,
  appendHistory,
  makeRunId,
  displayPath,
  openFreshSession,
  printIdentity,
  saveState,
  summarizeCookies,
  cookieLine,
} = require('./common');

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
  --ip-mode <auto|phone|proxy|none>  IP 변경 방법 (기본 auto: USB 테더링 폰 → 프록시 순으로 찾음)
  --require-ip-change      IP 를 바꿀 방법이 없으면 실행하지 않음
  --max-ip-attempts <n>    새 IP 를 받을 때까지 폰 네트워크를 껐다 켜는 최대 횟수 (기본 5)
  --avoid-recent <n>       최근 n 번의 실행에서 쓴 IP 는 다시 쓰지 않음 (기본 100)
  --adb-method <auto|airplane|data>  폰에서 끊는 방법 (기본 auto)
  --adb-path <경로>        adb 실행 파일 / --adb-serial <값> 폰이 여러 대일 때 기기 시리얼
  --headed                 브라우저 창을 띄워서 실행
  --chromium-path <경로>   사용할 Chromium 실행 파일 (환경변수 CHROMIUM_PATH 도 가능)
  -h, --help               도움말
`;

const ARG_SPEC = {
  defaults: {
    adDomainsFile: path.join(ROOT, 'config/ad-domains.txt'),
    runs: 1,
    interval: 0,
    waitMs: 5000,
    maxAdShots: 20,
  },
  values: {
    '--runs': 'runs',
    '--interval': 'interval',
    '--wait': 'waitMs',
    '--ad-domains': 'adDomainsFile',
    '--max-ad-shots': 'maxAdShots',
  },
  flags: { '--headed': 'headed' },
  ints: ['runs', 'interval', 'waitMs', 'maxAdShots'],
};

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

// ---------------------------------------------------------------- 실행 1회

async function runOnce(n, o, ctx) {
  const { urls, ipSetup, adMatcher, track } = ctx;
  const prev = readJson(o.stateFile);
  const avoidIps = loadRecentIps(o, prev);
  const runId = makeRunId();
  const runDir = path.join(o.outDir, runId);
  const startedAt = new Date().toISOString();

  log(`\n=== 실행 #${n}  (${runId}) ===`);
  const renewal = ipSetup.mode === 'phone' ? await renewIpWithPhone(o, ipSetup.phone, avoidIps) : null;
  const session = await openFreshSession(o, ipSetup.proxies, prev, { track, avoidIps });
  const { browser, context, profile, proxy, ip } = session;
  const ipMethod = describeIpMethod(ipSetup, { proxy, renewal });
  fs.mkdirSync(runDir, { recursive: true });
  const ipChanged = printIdentity(session, prev, ipMethod);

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
  log(`쿠키      : ${cookieLine(cookies)}`);

  const { _keys: cookieKeys, ...cookieReport } = cookies;
  const report = {
    runId,
    mode: 'auto',
    startedAt,
    finishedAt: new Date().toISOString(),
    identity: {
      ip,
      previousIp: (prev && prev.ip) || null,
      ipChangedFromLastRun: ipChanged,
      ipMode: ipSetup.mode,
      ipMethod,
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
  saveState(o, { runId, ip, proxy, profile, cookieKeys });
  appendHistory(o.outDir, {
    runId,
    mode: 'auto',
    time: report.finishedAt,
    ip,
    ipMode: ipSetup.mode,
    proxy: report.identity.proxy,
    browser: profile.summary,
    cookies: cookies.total,
    cookiesSameAsLastRun: cookies.sameAsLastRunCount,
    pages: pages.map((p) => ({ url: p.url, ok: p.ok, adRequests: p.adRequestCount, adSlots: (p.adSlots || []).length })),
  });

  log(`결과      : ${displayPath(path.join(runDir, 'report.json'))}`);
  return report;
}

// ---------------------------------------------------------------- main

async function main() {
  const o = parseArgs(process.argv.slice(2), ARG_SPEC);
  if (o.help) {
    log(HELP);
    return;
  }
  if (o.runs < 1) throw new Error('--runs 는 1 이상이어야 합니다');

  const urls = loadUrls(o);
  if (!urls.length) throw new Error(`모니터링할 URL 이 없습니다. 명령행에 URL 을 주거나 ${o.urlsFile} 에 적어 주세요.`);

  const ipSetup = await prepareIpChange(o);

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
      await runOnce(n, o, { urls, ipSetup, adMatcher, track });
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

module.exports = { main };
