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
const { prepareIpChange, obtainNewIp, loadRecentIps, describeIpMethod } = require('./ipchange');
const {
  log,
  warn,
  parseArgs,
  loadUrls,
  readJson,
  appendHistory,
  loadHistory,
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
첫 탭의 [세탁] 버튼을 누르면 새 IP·새 쿠키·새 브라우저 정보로 다시 엽니다.
브라우저 창을 닫거나 [모니터링 끝내기] 를 누르면 끝납니다.

IP 변경 방법 (--ip-mode, 기본 auto: 폰 → 프록시 → (--require-ip-change 면) 반자동 순):
  phone   USB 테더링 중인 안드로이드 폰의 비행기모드를 껐다 켜서 새 IP 받기 (무료, 완전 자동)
  proxy   config/proxies.txt 의 프록시 사용
  manual  반자동: 폰 비행기모드를 직접 껐다 켜면 새 IP 가 잡힐 때까지 기다렸다가 진행 (USB 없이, 아이폰도 가능)
  none    IP 를 바꾸지 않음

옵션:
  --repeat                 브라우저 창을 닫아도 끝내지 않고 세탁해서 다시 열기
  --max-sessions <n>       최대 세션 수 (기본 0 = 제한 없음)
  --ip-mode <auto|phone|proxy|manual|none>  IP 변경 방법 (기본 auto)
  --require-ip-change      IP 를 바꿀 방법이 없으면 반자동으로 기다림 (없으면 같은 IP 로 열림)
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
  defaults: { headed: true, headless: false, closeAfter: 0, repeat: false, maxSessions: 0 },
  values: { '--close-after': 'closeAfter', '--max-sessions': 'maxSessions' },
  flags: { '--headless': 'headless', '--repeat': 'repeat' },
  ints: ['closeAfter', 'maxSessions'],
};

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const HISTORY_SHOWN = 50; // 첫 탭 옆에 보여줄 최근 접속 기록 수

function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 지금 세션 + 최근 기록에서 IP 별 사용 횟수 */
function countIps(rows) {
  const counts = new Map();
  for (const r of rows) if (r.ip) counts.set(r.ip, (counts.get(r.ip) || 0) + 1);
  return counts;
}

/** 첫 탭 옆 "최근 접속 IP 기록" 칸: 같은 IP 가 두 번 이상이면 빨간 "중복" 표시 */
function buildHistoryHtml(current, history) {
  const rows = [{ ...current, now: true }, ...history].slice(0, HISTORY_SHOWN);
  const counts = countIps(rows);
  const dups = [...counts].filter(([, c]) => c > 1);
  const summary = dups.length
    ? `<p class="dupsum bad">최근 ${rows.length}회 중 <b>중복 IP ${dups.length}개</b>: ${dups
        .map(([ip, c]) => `${esc(ip)} (${c}회)`)
        .join(', ')}</p>`
    : `<p class="dupsum ok">최근 ${rows.length}회 접속 중 <b>중복 IP 없음</b></p>`;
  const body = rows
    .map((r) => {
      const c = r.ip ? counts.get(r.ip) : 0;
      const badge = c > 1 ? `<span class="badge red">중복 ${c}회</span>` : r.now ? '<span class="badge green">지금</span>' : '';
      const browser = String(r.browser || '').split(' / ').slice(0, 2).join(' · ');
      const data = `data-time="${esc(r.now ? '지금' : fmtTime(r.time))}" data-ip="${esc(r.ip || '-')}" data-browser="${esc(
        browser
      )}" data-mark="${c > 1 ? `중복 ${c}회` : ''}"`;
      return (
        `<tr class="${r.now ? 'now' : ''}${c > 1 ? ' dup' : ''}" ${data}>` +
        `<td>${r.now ? '지금' : esc(fmtTime(r.time))}</td>` +
        `<td><span class="mono">${esc(r.ip || '-')}</span><div class="muted">${esc(browser)}</div></td>` +
        `<td>${badge}</td></tr>`
      );
    })
    .join('');
  return `<aside class="side">
  <div class="sidehead"><h2>최근 접속 IP 기록</h2><button id="copyhist" class="small" type="button">기록 복사</button></div>
  ${summary}
  <div class="histwrap"><table class="hist">
    <thead><tr><th>시간</th><th>IP / 브라우저</th><th></th></tr></thead>
    <tbody>${body}</tbody>
  </table></div>
  <p class="muted">마우스로 드래그해서 골라 복사할 수 있습니다 · 전체 기록: output\\history.jsonl</p>
</aside>`;
}

/** 첫 탭에 보여줄 세션 정보 페이지 (네트워크 요청 없이 로컬에서 그림) */
function buildInfoHtml({ runId, ip, prevIp, ipMethod, profile, urls, repeat = false, history = [], current }) {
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
  .layout { max-width:1180px; margin:0 auto; padding:28px 16px 40px; display:grid;
            grid-template-columns:minmax(0,760px) 360px; gap:24px; justify-content:center; align-items:start; }
  main { min-width:0; }
  .side { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; }
  .side h2 { margin:0; font-size:15px; }
  .sidehead { display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px; }
  .side, .hist, .hist td { user-select:text; -webkit-user-select:text; cursor:text; }
  button.small { font-size:12px; padding:5px 10px; border-radius:8px; background:transparent; color:var(--accent);
                 border:1px solid var(--line); cursor:pointer; }
  .actions { display:flex; flex-wrap:wrap; gap:10px; margin:0 0 16px; }
  .actions button { font-weight:600; }
  button:disabled { opacity:.6; cursor:default; }
  .dupsum { margin:0 0 10px; font-size:13px; } .dupsum.ok { color:#067647; } .dupsum.bad { color:#b42318; }
  .histwrap { max-height:560px; overflow:auto; }
  table.hist { width:100%; border-collapse:collapse; font-size:13px; }
  .hist th { text-align:left; color:var(--muted); font-weight:500; padding:6px 4px; border-bottom:1px solid var(--line);
             position:sticky; top:0; background:var(--card); }
  .hist td { padding:6px 4px; border-bottom:1px solid var(--line); vertical-align:top; white-space:nowrap; }
  .hist tr.now td { background:rgba(47,111,236,.08); }
  .hist tr.dup .mono { color:#b42318; font-weight:600; }
  .muted { color:var(--muted); font-size:12px; }
  @media (max-width:1100px) { .layout { grid-template-columns:minmax(0,1fr); max-width:760px; } }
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
  .stop { background:transparent; color:#d92d20; border:1px solid #d92d20; }
  @media (max-width:480px) { dl div { grid-template-columns:1fr; gap:2px; } }
</style></head>
<body><div class="layout"><main>
  <h1>깨끗한 새 브라우저</h1>
  <p class="sub">쿠키 · 캐시 · 방문 기록이 전혀 없는 상태로 시작했습니다.</p>
  <div class="actions">
    <button id="renew" type="button">새 IP · 새 쿠키 · 새 브라우저로 세탁</button>
    <button id="stop" class="stop" type="button">모니터링 끝내기</button>
  </div>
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
  <p class="note">다 봤으면 위의 <b>[세탁]</b>을 누르세요. 이 세션의 쿠키 · 캐시 · 기록을 모두 지우고
  <b>새 IP · 새 쿠키 · 새 브라우저 정보로 네이버를 다시 엽니다.</b><br>
  ${repeat ? '브라우저 창을 닫아도 세탁해서 다시 엽니다. 끝내려면 [모니터링 끝내기]를 누르세요.' : '브라우저 창을 닫거나 [모니터링 끝내기]를 누르면 프로그램이 끝납니다.'}</p>
  <p class="id">세션 ${esc(runId)}</p>
</main>
${current ? buildHistoryHtml(current, history) : ''}
</div>
<script>
  document.getElementById('go').addEventListener('submit', function (e) {
    e.preventDefault();
    var v = document.getElementById('u').value.trim();
    if (!v) return;
    if (!/^https?:\\/\\//i.test(v)) v = 'https://' + v;
    location.href = v;
  });
  function act(name, btn, label) {
    document.querySelectorAll('.actions button').forEach(function (b) { b.disabled = true; });
    btn.textContent = label;
    if (window.admonAction) window.admonAction(name);
  }
  var renew = document.getElementById('renew');
  renew.addEventListener('click', function () { act('renew', renew, '세탁하는 중... 잠시 후 새 창이 열립니다'); });
  var stop = document.getElementById('stop');
  stop.addEventListener('click', function () { act('stop', stop, '종료하는 중...'); });

  // 접속 기록 복사 (탭으로 구분 → 엑셀/메모장에 붙여넣기 가능)
  var copyBtn = document.getElementById('copyhist');
  if (copyBtn) copyBtn.addEventListener('click', function () {
    var TAB = String.fromCharCode(9), NL = String.fromCharCode(10);
    var lines = [['시간', 'IP', '브라우저', '표시'].join(TAB)];
    document.querySelectorAll('.hist tbody tr').forEach(function (tr) {
      lines.push([tr.dataset.time, tr.dataset.ip, tr.dataset.browser, tr.dataset.mark].join(TAB));
    });
    var ta = document.createElement('textarea');
    ta.value = lines.join(NL);
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    copyBtn.textContent = ok ? '복사됨 ✓' : '복사 실패 - 드래그해서 복사하세요';
    setTimeout(function () { copyBtn.textContent = '기록 복사'; }, 2000);
  });
</script>
</body></html>`;
}

/** 사용자가 창(모든 탭)을 닫거나, 브라우저가 끝나거나, 제한 시간이 지나거나, 중단 요청이 오면 끝납니다. */
function waitUntilDone(browser, context, closeAfterSec, onCookies, control) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (reason) => {
      if (done) return;
      done = true;
      clearInterval(snapshot);
      control.finish = null;
      resolve(reason);
    };
    control.finish = finish;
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
  });
}

/** 브라우저 세션 1번: 새 IP 확보 → 깨끗한 브라우저 열기 → 사용자가 닫을 때까지 대기 → 정리 */
async function runSession(o, { urls, ipSetup, control, hooks }) {
  const prev = readJson(o.stateFile);
  const avoidIps = loadRecentIps(o, prev);
  const runId = makeRunId();
  log(`\n=== 깨끗한 브라우저 열기  (${runId}) ===`);

  // 폰(자동/반자동)이면 브라우저를 열기 전에 새 IP 를 확보
  const renewal = await obtainNewIp(o, ipSetup, avoidIps, () => control.stop);
  if (renewal === false || control.stop) return null;

  const session = await openFreshSession(o, ipSetup.proxies, prev, { fitToScreen: true, avoidIps });
  const { browser, context, profile, proxy, ip } = session;
  const ipMethod = describeIpMethod(ipSetup, { proxy, renewal });
  printIdentity(session, prev, ipMethod);
  log('쿠키      : 0개 (완전히 빈 상태로 시작)');

  // 바로 저장해 둬서, 창을 닫기 전에 프로그램이 강제 종료돼도 다음 실행은 이번과 다르게 열리도록 함
  saveState(o, { runId, ip, proxy, profile, cookieKeys: [] });

  let lastCookies = [];
  const done = waitUntilDone(browser, context, o.closeAfter, (c) => (lastCookies = c), control);

  // 첫 탭: 세션 정보 (+ 반복 모드면 [모니터링 끝내기] 버튼)
  const info = await context.newPage();
  info.on('pageerror', (e) => warn(`[경고] 첫 탭 화면 스크립트 오류 (버튼이 안 될 수 있음): ${e.message}`));
  // 첫 탭의 [세탁] / [모니터링 끝내기] 버튼 → 프로그램으로 전달 (첫 탭 안내 페이지에서 누른 것만 받음)
  await info.exposeBinding('admonAction', (source, name) => {
    if (source.frame.url() !== 'about:blank' || !control.finish) return;
    if (name === 'renew') control.finish('renew');
    if (name === 'stop') {
      control.stop = true;
      control.finish('stopped');
    }
  });
  const history = loadHistory(o.outDir, HISTORY_SHOWN - 1);
  const current = { time: new Date().toISOString(), ip, ipMode: ipSetup.mode, browser: profile.summary };
  const used = ip ? history.filter((h) => h.ip === ip).length : 0;
  log(`IP 기록   : 최근 ${history.length}회 접속 중 이 IP 사용 ${used}번${used ? ' (중복!)' : ' (중복 없음)'}`);
  await info.setContent(
    buildInfoHtml({ runId, ip, prevIp: prev && prev.ip, ipMethod, profile, urls, repeat: o.repeat, history, current })
  );

  // 시작 URL 탭들 (첫 번째 URL 탭을 맨 앞에 보여줌)
  let front = info;
  for (const u of urls) {
    const p = await context.newPage();
    if (front === info) front = p;
    p.goto(u, { timeout: 60000 }).catch((e) => warn(`[경고] ${u} 열기 실패: ${String(e.message).split('\n')[0]}`));
  }
  await front.bringToFront().catch(() => {});

  log('\n브라우저가 열렸습니다.');
  log('  - 다 봤으면 첫 탭의 [세탁] → 새 IP·새 쿠키·새 브라우저로 다시 열림');
  log(`  - ${o.repeat ? '브라우저 창을 닫아도 세탁해서 다시 열림, ' : '브라우저 창 닫기 또는 '}[모니터링 끝내기] → 종료`);
  if (hooks.onReady) await hooks.onReady({ browser, context, profile, proxy, ip, info, control });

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
  log('정리      : 이 세션의 쿠키·캐시·방문 기록을 모두 삭제했습니다.');
  return { runId, ip, proxy, profile, cookies, reason };
}

/**
 * @param {string[]} argv
 * @param {{onReady?: (s:object) => any}} [hooks]  테스트용: 창이 열린 직후 호출
 * @returns 세션 결과 배열 (종료 사유 reason: renew | closed | stopped | disconnected | timeout | interrupted)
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

  const control = { stop: false, finish: null };
  const onSigint = () => {
    control.stop = true;
    if (control.finish) control.finish('interrupted');
  };
  process.on('SIGINT', onSigint);

  const results = [];
  try {
    for (let n = 1; ; n++) {
      const r = await runSession(o, { urls, ipSetup, control, hooks });
      if (r) results.push(r);
      // [세탁] 을 눌렀거나, --repeat 에서 창을 닫았으면 → 전부 새로 바꿔서 다시 열기
      const again =
        r && !control.stop && (r.reason === 'renew' || (o.repeat && ['closed', 'disconnected', 'timeout'].includes(r.reason)));
      if (!again || (o.maxSessions > 0 && n >= o.maxSessions)) break;
      log('\n▶ 세탁: 새 IP · 새 쿠키 · 새 브라우저 정보로 다시 엽니다...');
    }
  } finally {
    process.off('SIGINT', onSigint);
  }
  log(`\n모니터링을 끝냈습니다. (브라우저 세션 ${results.length}번)`);
  return results;
}

if (require.main === module) {
  run(process.argv.slice(2)).catch((e) => {
    console.error(`[오류] ${e.message}`);
    process.exit(1);
  });
}

module.exports = { run, buildInfoHtml };
