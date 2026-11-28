#!/usr/bin/env node
'use strict';
/**
 * 수동 모니터링용 "깨끗한 브라우저" 실행기
 *
 * 실행할 때마다 새 IP · 빈 쿠키 · 새 브라우저 정보를 가진 브라우저 창을 엽니다.
 * 그 창에서 직접 사이트를 돌아보며 광고를 확인하고, 다 보면 창을 닫으면 됩니다.
 * 창을 닫으면 이 세션의 쿠키 · 캐시 · 방문 기록은 임시 프로필과 함께 모두 삭제되고,
 * 다음 실행은 또 다른 IP / 쿠키 / 브라우저 정보로 열립니다.
 */
const { prepareIpChange, renewIpWithPhone, loadRecentIps, describeIpMethod } = require('./ipchange');
const {
  log,
  warn,
  parseArgs,
  loadUrls,
  readJson,
  appendHistory,
  makeRunId,
  openFreshSession,
  printIdentity,
  saveState,
  summarizeCookies,
  cookieLine,
} = require('./common');

const HELP = `
사용법: node src/open-browser.js [옵션] [시작 URL ...]

새 IP · 빈 쿠키 · 새 브라우저 정보를 가진 깨끗한 브라우저 창을 엽니다.
창을 닫으면 이 세션의 쿠키 · 캐시 · 방문 기록은 모두 삭제되고,
다음 실행은 다른 IP / 쿠키 / 브라우저 정보로 열립니다.
시작 URL 을 주지 않으면 config/urls.txt 의 URL 을 탭으로 엽니다 (없으면 안내 페이지만).

IP 변경 방법 (--ip-mode, 기본 auto: 폰 → 프록시 순으로 찾음):
  phone   USB 테더링 중인 안드로이드 폰의 비행기모드를 껐다 켜서 새 IP 받기 (무료)
  proxy   config/proxies.txt 의 프록시 사용
  none    IP 를 바꾸지 않음

옵션:
  --ip-mode <auto|phone|proxy|none>  IP 변경 방법 (기본 auto)
  --require-ip-change      IP 를 바꿀 방법이 없으면 열지 않음
  --max-ip-attempts <n>    새 IP 를 받을 때까지 폰 네트워크를 껐다 켜는 최대 횟수 (기본 5)
  --avoid-recent <n>       최근 n 번의 실행에서 쓴 IP 는 다시 쓰지 않음 (기본 100, 0 이면 직전 IP 만)
  --adb-method <auto|airplane|data>  폰에서 끊는 방법: 비행기모드 / 모바일 데이터 (기본 auto)
  --adb-path <경로>        adb 실행 파일 (기본: tools/platform-tools → PATH)
  --adb-serial <값>        폰이 여러 대일 때 사용할 기기 시리얼
  --device <any|desktop|mobile>   기기 종류 (기본 any: PC 60% / 모바일 40%)
  --locale <값>            브라우저 언어 (기본 ko-KR)
  --timezone <값>          시간대 (기본 Asia/Seoul) - 프록시 지역과 맞추는 것을 권장
  --proxies <파일>         프록시 목록 파일 (기본 config/proxies.txt)
  --urls <파일>            시작 URL 목록 파일 (기본 config/urls.txt)
  --state <파일>           직전 실행 정보 파일 (기본 .state/last-run.json)
  --ip-check-url <URL|none>  출구 IP 확인 주소 (기본 https://api.ipify.org?format=json)
  --max-proxy-attempts <n> 프록시 재시도 최대 횟수 (기본 5)
  --close-after <초>       지정한 시간이 지나면 자동으로 닫기 (기본 0 = 직접 닫을 때까지)
  --headless               창 없이 실행 (테스트용)
  --chromium-path <경로>   사용할 Chromium 실행 파일 (환경변수 CHROMIUM_PATH 도 가능)
  -h, --help               도움말
`;

const ARG_SPEC = {
  defaults: { headed: true, headless: false, closeAfter: 0 },
  values: { '--close-after': 'closeAfter' },
  flags: { '--headless': 'headless' },
  ints: ['closeAfter'],
};

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** 첫 탭에 보여줄 세션 정보 페이지 (네트워크 요청 없이 로컬에서 그림) */
function buildInfoHtml({ runId, ip, prevIp, ipMethod, profile, urls }) {
  const o = profile.contextOptions;
  let ipBadge;
  if (!ip) ipBadge = ['gray', '확인 안 함'];
  else if (!prevIp) ipBadge = ['gray', '첫 실행'];
  else if (ip !== prevIp) ipBadge = ['green', `직전 ${prevIp} → 변경됨`];
  else ipBadge = ['red', '직전 실행과 같은 IP'];

  const methodRow = ipMethod
    ? esc(ipMethod)
    : '<span class="warn">없음 — 폰(USB 테더링)이나 프록시가 없어 IP 가 바뀌지 않습니다</span>';
  const links = urls.map((u) => `<li><a href="${esc(u)}">${esc(u)}</a></li>`).join('');

  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>새 세션 준비됨</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --text:#1d2330; --muted:#667085; --line:#e4e7ec; --accent:#2f6fec; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#14161b; --card:#1d2027; --text:#e8eaf0; --muted:#9aa3b5; --line:#2e333d; --accent:#6d9bff; }
  }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.55 system-ui,-apple-system,"Segoe UI","Malgun Gothic",sans-serif; }
  main { max-width:760px; margin:0 auto; padding:28px 16px 40px; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:var(--muted); margin:0 0 18px; }
  dl { background:var(--card); border:1px solid var(--line); border-radius:12px; margin:0; padding:6px 18px; }
  dl div { display:grid; grid-template-columns:120px 1fr; gap:12px; padding:10px 0; border-bottom:1px solid var(--line); }
  dl div:last-child { border-bottom:0; }
  dt { color:var(--muted); }
  dd { margin:0; overflow-wrap:anywhere; }
  .mono { font:12.5px/1.5 ui-monospace,Consolas,monospace; }
  .badge { display:inline-block; font-size:12px; padding:1px 8px; border-radius:999px; margin-left:6px; vertical-align:1px; }
  .green { background:#dcfae6; color:#067647; } .red { background:#fee4e2; color:#b42318; } .gray { background:#eaecf0; color:#475467; }
  .warn { color:#b54708; }
  form { display:flex; gap:8px; margin:20px 0 6px; }
  input { flex:1; min-width:0; font:inherit; padding:10px 12px; border:1px solid var(--line); border-radius:10px; background:var(--card); color:var(--text); }
  button { font:inherit; padding:10px 18px; border:0; border-radius:10px; background:var(--accent); color:#fff; cursor:pointer; }
  h2 { font-size:15px; margin:22px 0 6px; }
  ul { margin:0; padding-left:20px; } a { color:var(--accent); }
  .note { margin-top:22px; padding:12px 14px; border-radius:10px; background:var(--card); border:1px solid var(--line); }
  .id { color:var(--muted); font-size:12px; margin-top:14px; }
  @media (max-width:480px) { dl div { grid-template-columns:1fr; gap:2px; } }
</style></head>
<body><main>
  <h1>깨끗한 새 브라우저</h1>
  <p class="sub">쿠키 · 캐시 · 방문 기록이 전혀 없는 상태로 시작했습니다.</p>
  <dl>
    <div><dt>출구 IP</dt><dd><b>${esc(ip || '-')}</b><span class="badge ${ipBadge[0]}">${esc(ipBadge[1])}</span></dd></div>
    <div><dt>IP 변경</dt><dd>${methodRow}</dd></div>
    <div><dt>브라우저</dt><dd>${esc(profile.summary)}</dd></div>
    <div><dt>User-Agent</dt><dd class="mono">${esc(profile.userAgent)}</dd></div>
    <div><dt>화면</dt><dd>${o.screen.width}×${o.screen.height}, 픽셀 비율 ${o.deviceScaleFactor}, ${o.isMobile ? '모바일 (터치)' : 'PC'}</dd></div>
    <div><dt>언어 / 시간대</dt><dd>${esc(o.locale)} / ${esc(o.timezoneId)}</dd></div>
    <div><dt>쿠키</dt><dd><b>0개</b><span class="badge green">완전히 빈 상태</span></dd></div>
  </dl>
  <form id="go"><input id="u" type="text" inputmode="url" autocomplete="off" placeholder="방문할 주소 (예: news.naver.com)" autofocus><button>열기</button></form>
  ${links ? `<h2>바로가기</h2><ul>${links}</ul>` : ''}
  <p class="note">모니터링이 끝나면 <b>브라우저 창을 닫으세요.</b> 이 세션의 쿠키 · 캐시 · 기록은 모두 삭제되고,
  다음에 다시 실행하면 또 다른 IP · 쿠키 · 브라우저 정보로 열립니다.</p>
  <p class="id">세션 ${esc(runId)}</p>
</main>
<script>
  document.getElementById('go').addEventListener('submit', function (e) {
    e.preventDefault();
    var v = document.getElementById('u').value.trim();
    if (!v) return;
    if (!/^https?:\\/\\//i.test(v)) v = 'https://' + v;
    location.href = v;
  });
</script>
</body></html>`;
}

/** 사용자가 창(모든 탭)을 닫거나, 브라우저가 끝나거나, 제한 시간이 지나면 끝납니다. */
function waitUntilDone(browser, context, closeAfterSec, onCookies) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (reason) => {
      if (done) return;
      done = true;
      clearInterval(snapshot);
      resolve(reason);
    };
    // 브라우저가 먼저 끝나버려도 쿠키 비교를 할 수 있게 주기적으로 쿠키 목록을 받아 둡니다
    const take = () => context.cookies().then(onCookies, () => {});
    const snapshot = setInterval(take, 5000);
    const check = () => {
      if (context.pages().length === 0) finish('closed');
    };
    const watch = (page) => {
      page.on('load', take);
      page.on('close', () => setTimeout(check, 300));
    };
    context.pages().forEach(watch);
    context.on('page', watch);
    browser.on('disconnected', () => finish('disconnected'));
    if (closeAfterSec > 0) setTimeout(() => finish('timeout'), closeAfterSec * 1000);
    process.once('SIGINT', () => finish('interrupted'));
  });
}

/**
 * @param {string[]} argv
 * @param {{onReady?: (s:object) => any}} [hooks]  테스트용: 창이 열린 직후 호출
 */
async function run(argv, hooks = {}) {
  const o = parseArgs(argv, ARG_SPEC);
  if (o.help) {
    log(HELP);
    return null;
  }
  if (o.headless) o.headed = false;

  const urls = loadUrls(o);
  const ipSetup = await prepareIpChange(o);
  const prev = readJson(o.stateFile);
  const avoidIps = loadRecentIps(o, prev);
  const runId = makeRunId();
  log(`\n=== 깨끗한 브라우저 열기  (${runId}) ===`);

  // 폰 테더링이면 브라우저를 열기 전에 통신사에서 새 IP 를 받아 둠
  const renewal = ipSetup.mode === 'phone' ? await renewIpWithPhone(o, ipSetup.phone, avoidIps) : null;
  const session = await openFreshSession(o, ipSetup.proxies, prev, { fitToScreen: true, avoidIps });
  const { browser, context, profile, proxy, ip } = session;
  const ipMethod = describeIpMethod(ipSetup, { proxy, renewal });
  printIdentity(session, prev, ipMethod);
  log('쿠키      : 0개 (완전히 빈 상태로 시작)');

  // 바로 저장해 둬서, 창을 닫기 전에 프로그램이 강제 종료돼도 다음 실행은 이번과 다르게 열리도록 함
  saveState(o, { runId, ip, proxy, profile, cookieKeys: [] });

  let lastCookies = [];
  const done = waitUntilDone(browser, context, o.closeAfter, (c) => {
    lastCookies = c;
  });

  const info = await context.newPage();
  await info.setContent(buildInfoHtml({ runId, ip, prevIp: prev && prev.ip, ipMethod, profile, urls }));
  for (const u of urls) {
    const p = await context.newPage();
    p.goto(u, { timeout: 60000 }).catch((e) => warn(`[경고] ${u} 열기 실패: ${String(e.message).split('\n')[0]}`));
  }
  await info.bringToFront().catch(() => {});

  log('\n브라우저가 열렸습니다. 모니터링이 끝나면 브라우저 창을 닫으세요.');
  log('(창을 닫으면 이 세션의 쿠키·캐시·방문 기록은 모두 삭제됩니다)');
  if (hooks.onReady) await hooks.onReady({ browser, context, profile, proxy, ip, info });

  const reason = await done;
  if (browser.isConnected()) lastCookies = await context.cookies().catch(() => lastCookies);
  await browser.close().catch(() => {});

  const cookies = summarizeCookies(lastCookies, prev && prev.cookieKeys);
  saveState(o, { runId, ip, proxy, profile, cookieKeys: cookies._keys });
  appendHistory(o.outDir, {
    runId,
    mode: 'manual',
    time: new Date().toISOString(),
    ip,
    ipMode: ipSetup.mode,
    proxy: proxy ? proxy.label : null,
    browser: profile.summary,
    cookies: cookies.total,
    cookiesSameAsLastRun: cookies.sameAsLastRunCount,
    closedBy: reason,
  });

  log(`\n쿠키      : 이번 세션에서 받은 쿠키 ${cookieLine(cookies)}`);
  log('완료      : 브라우저를 닫았습니다. 이 세션의 쿠키·캐시·방문 기록은 모두 삭제되었습니다.');
  log('            다음에 다시 실행하면 다른 IP·쿠키·브라우저 정보로 열립니다.');
  return { runId, ip, proxy, profile, cookies, reason };
}

if (require.main === module) {
  run(process.argv.slice(2)).catch((e) => {
    console.error(`[오류] ${e.message}`);
    process.exit(1);
  });
}

module.exports = { run, buildInfoHtml };
