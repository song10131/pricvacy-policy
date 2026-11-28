'use strict';
/**
 * IP 를 바꾸는 방법을 정하고, 실행마다 새 IP 를 확보합니다.
 *
 *  - phone : USB 테더링 중인 안드로이드 폰의 비행기모드를 껐다 켜서 통신사에서 새 IP 를 받음 (무료)
 *  - proxy : config/proxies.txt 의 프록시를 돌려 씀
 *  - none  : 바꿀 방법이 없음 (쿠키와 브라우저 정보만 바뀜)
 *
 * "새 IP" = 직전 실행 IP 와도, 최근 N 번(기본 100번)의 실행에서 쓴 IP 와도 다른 IP.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');

const { loadProxies } = require('./proxy');
const { findAdb, connectPhone } = require('./adb');

const log = (...a) => console.log(...a);
const warn = (...a) => console.warn(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PHONE_SETUP_HELP = `
  [휴대폰 테더링 준비 - 처음 한 번]
   1) 폰 설정 → 휴대전화 정보 → 소프트웨어 정보 → "빌드번호" 7번 누르기 (개발자 옵션 켜짐)
   2) 설정 → 개발자 옵션 → "USB 디버깅" 켜기
   3) 폰을 USB 로 PC 에 연결 → 폰 화면의 "USB 디버깅 허용" 창에서 "항상 허용" 체크 후 허용
   4) 설정 → 연결 → 모바일 핫스팟 및 테더링 → "USB 테더링" 켜기
   5) PC 의 와이파이 끄기 / 랜선 뽑기 (PC 인터넷이 폰을 거쳐야 함)
  폰이 계속 안 잡히면 삼성 USB 드라이버를 설치하세요: https://developer.samsung.com/android-usb-driver`;

// ---------------------------------------------------------------- 공인 IP 확인 (브라우저 없이)

function parseIp(text) {
  const t = String(text).trim();
  try {
    const j = JSON.parse(t);
    return String(j.ip || j.query || j.origin || t).trim();
  } catch {
    return t.slice(0, 64);
  }
}

/** 연결을 재사용하지 않는 요청으로 지금 PC 의 공인 IP 를 확인 (네트워크가 바뀌어도 옛 연결을 안 씀) */
function getPublicIp(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(
      u,
      { agent: false, timeout: timeoutMs, headers: { 'cache-control': 'no-cache', 'user-agent': 'ad-monitor' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          body += d;
          if (body.length > 4096) req.destroy(new Error('응답이 너무 깁니다'));
        });
        res.on('end', () => (res.statusCode === 200 ? resolve(parseIp(body)) : reject(new Error(`HTTP ${res.statusCode}`))));
      }
    );
    req.on('timeout', () => req.destroy(new Error('시간 초과')));
    req.on('error', reject);
  });
}

async function waitForIp(url, totalMs) {
  const end = Date.now() + totalMs;
  while (Date.now() < end) {
    try {
      return await getPublicIp(url, 5000);
    } catch {
      await sleep(2000);
    }
  }
  return null;
}

/** 직전 실행 IP + 최근 n 번 실행에서 쓴 IP */
function loadRecentIps(o, prev) {
  const ips = new Set();
  if (prev && prev.ip) ips.add(prev.ip);
  const file = path.join(o.outDir, 'history.jsonl');
  if (o.avoidRecent > 0 && fs.existsSync(file)) {
    const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-o.avoidRecent);
    for (const l of lines) {
      try {
        const ip = JSON.parse(l).ip;
        if (ip) ips.add(ip);
      } catch {
        /* 깨진 줄 무시 */
      }
    }
  }
  return ips;
}

// ---------------------------------------------------------------- 방법 결정

/**
 * @returns {Promise<{mode:'phone'|'proxy'|'none', proxies:object[], phone?:object}>}
 */
async function prepareIpChange(o) {
  const want = o.ipMode; // auto | phone | proxy | none
  const proxies = want === 'none' ? [] : loadProxies(o.proxiesFile, warn);

  if (want === 'auto' || want === 'phone') {
    const adbPath = await findAdb(o.adbPath);
    if (!adbPath && want === 'phone') {
      throw new Error('adb 를 찾을 수 없습니다. .bat 으로 실행하면 자동으로 받습니다 (tools\\platform-tools).');
    }
    if (adbPath) {
      const r = await connectPhone(adbPath, { serial: o.adbSerial, method: o.adbMethod });
      if (r.phone) {
        if (proxies.length) warn('[안내] 휴대폰 테더링으로 IP 를 바꾸므로 config/proxies.txt 의 프록시는 쓰지 않습니다.');
        log(`[IP 변경] 휴대폰 연결됨: ${r.phone.label} - ${r.phone.methodLabel} 방식`);
        if (await r.phone.ensureWifiOff().catch(() => false)) {
          log('[IP 변경] 폰 와이파이가 켜져 있어서 껐습니다 (와이파이로 나가면 IP 가 안 바뀜)');
        }
        return { mode: 'phone', proxies: [], phone: r.phone };
      }
      if (r.problem === 'unauthorized') {
        throw new Error('폰 화면에 "USB 디버깅을 허용하시겠습니까?" 창이 떠 있습니다. "항상 허용"에 체크하고 [허용]을 누른 뒤 다시 실행하세요.');
      }
      if (r.problem === 'offline') {
        throw new Error('폰 연결 상태가 불안정합니다 (offline). USB 케이블을 뺐다가 다시 꽂고 실행하세요.');
      }
      if (want === 'phone') throw new Error(`USB 로 연결된 안드로이드 폰을 찾지 못했습니다.${PHONE_SETUP_HELP}`);
    }
  }

  if (want === 'auto' || want === 'proxy') {
    if (proxies.length) {
      log(`[IP 변경] 프록시 ${proxies.length}개 사용`);
      if (proxies.length === 1) warn('[안내] 프록시가 1개입니다. 회전형(rotating) 게이트웨이가 아니면 IP 가 같을 수 있습니다.');
      return { mode: 'proxy', proxies };
    }
    if (want === 'proxy') throw new Error(`프록시가 없습니다 (${o.proxiesFile}).`);
  }

  const msg = 'IP 를 바꿀 방법이 없습니다: USB 테더링 중인 안드로이드 폰도, config/proxies.txt 의 프록시도 없습니다.';
  if (o.requireIpChange) throw new Error(`${msg}${PHONE_SETUP_HELP}`);
  warn(`[경고] ${msg}\n       IP 는 바뀌지 않고 쿠키와 브라우저 정보만 새로 바뀝니다.${PHONE_SETUP_HELP}`);
  return { mode: 'none', proxies: [] };
}

// ---------------------------------------------------------------- 폰으로 새 IP 받기

/**
 * 폰 네트워크를 껐다 켜서 avoidIps 에 없는 새 IP 를 받을 때까지 반복합니다.
 * @returns {Promise<{ip:string, before:string|null, attempts:number}>}
 */
async function renewIpWithPhone(o, phone, avoidIps) {
  const url = o.ipCheckUrl;
  const before = await getPublicIp(url).catch(() => null);
  log(`[IP 변경] 현재 IP: ${before || '(확인 안 됨 - 폰 USB 테더링이 켜져 있는지 확인하세요)'}`);

  for (let attempt = 1; attempt <= o.maxIpAttempts; attempt++) {
    log(`[IP 변경] 폰 ${phone.methodLabel} 중... (${attempt}/${o.maxIpAttempts})`);
    await phone.disconnect();
    await sleep(3000);

    // 폰 네트워크를 끊었는데도 인터넷이 되면, PC 가 폰이 아닌 다른 회선(와이파이/랜)을 쓰는 것
    const leak = await getPublicIp(url, 4000).catch(() => null);
    if (leak) {
      await phone.reconnect().catch(() => {});
      throw new Error(
        `폰 네트워크를 끊었는데도 PC 인터넷이 됩니다 (IP ${leak}).\n` +
          '  PC 가 폰이 아닌 와이파이나 랜선으로 인터넷을 쓰고 있어서 IP 가 바뀌지 않습니다.\n' +
          '  PC 와이파이를 끄고 랜선을 뽑은 뒤, 폰 USB 테더링이 켜져 있는지 확인하고 다시 실행하세요.'
      );
    }

    await phone.reconnect();
    let ip = await waitForIp(url, 45000);
    if (!ip) {
      log('[IP 변경] 인터넷이 아직 안 돌아왔습니다. USB 테더링을 다시 켜 봅니다...');
      await phone.restartUsbTethering().catch(() => {});
      ip = await waitForIp(url, 20000);
    }
    if (!ip) {
      log('[IP 변경] 폰에서 "USB 테더링"을 다시 켜 주세요. 90초 기다립니다...');
      ip = await waitForIp(url, 90000);
    }
    if (!ip) throw new Error('폰 인터넷이 돌아오지 않았습니다. 폰의 모바일 데이터와 USB 테더링을 확인하세요.');

    if (ip !== before && !avoidIps.has(ip)) {
      log(`[IP 변경] 새 IP: ${ip}${before ? `  (이전 ${before})` : ''}`);
      return { ip, before, attempts: attempt };
    }
    log(`[IP 변경] ${ip} 는 ${ip === before ? '이전과 같은 IP' : '최근에 쓴 IP'}라서 다시 바꿉니다`);
  }
  throw new Error(`${o.maxIpAttempts}번 바꿔 봤지만 새 IP 를 받지 못했습니다. 잠시 후 다시 실행하세요.`);
}

/** 화면/콘솔에 보여줄 "IP 변경 방법" 설명 */
function describeIpMethod(ipSetup, { proxy, renewal } = {}) {
  if (ipSetup.mode === 'phone') {
    return `휴대폰 테더링 - ${ipSetup.phone.label}, ${ipSetup.phone.methodLabel}${renewal ? ` ${renewal.attempts}회` : ''}`;
  }
  if (ipSetup.mode === 'proxy') return proxy ? `프록시 ${proxy.label}` : '프록시';
  return null;
}

module.exports = { prepareIpChange, renewIpWithPhone, loadRecentIps, getPublicIp, describeIpMethod, PHONE_SETUP_HELP };
