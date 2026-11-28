'use strict';
/**
 * 프록시 목록 읽기/파싱/선택.
 * 프록시 비밀번호는 로그·리포트·상태 파일 어디에도 남기지 않습니다 (label 은 마스킹, key 는 해시).
 */
const fs = require('node:fs');
const crypto = require('node:crypto');

const SCHEMES = ['http', 'https', 'socks4', 'socks5'];
const DEFAULT_PORTS = { http: '80', https: '443', socks4: '1080', socks5: '1080' };

function normalize(line) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(line)) return line;
  const parts = line.split(':');
  if (parts.length === 2) return `http://${line}`;
  if (parts.length === 4) {
    const [host, port, user, pass] = parts;
    return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  throw new Error('형식을 알 수 없습니다 (예: http://아이디:비번@호스트:포트, 호스트:포트, 호스트:포트:아이디:비번)');
}

function parseProxy(line) {
  const url = new URL(normalize(line.trim()));
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (!SCHEMES.includes(scheme)) throw new Error(`지원하지 않는 프로토콜: ${scheme}`);
  if (!url.hostname) throw new Error('호스트가 없습니다');
  const port = url.port || DEFAULT_PORTS[scheme];
  const username = url.username ? decodeURIComponent(url.username) : '';
  const password = url.password ? decodeURIComponent(url.password) : '';
  if (scheme.startsWith('socks') && username) {
    throw new Error('Chromium은 아이디/비밀번호가 있는 SOCKS 프록시를 지원하지 않습니다 (http 프록시를 쓰세요)');
  }
  const server = `${scheme}://${url.hostname}:${port}`;
  return {
    server,
    username: username || undefined,
    password: password || undefined,
    label: username ? `${scheme}://${username}:***@${url.hostname}:${port}` : server,
    key: crypto.createHash('sha256').update(`${server}|${username}`).digest('hex').slice(0, 16),
  };
}

/** 파일이 없으면 빈 배열. 잘못된 줄은 경고 후 건너뜁니다. */
function loadProxies(file, warn = console.warn) {
  if (!file || !fs.existsSync(file)) return [];
  const out = [];
  const seen = new Set();
  fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      try {
        const p = parseProxy(line);
        if (seen.has(p.key)) return;
        seen.add(p.key);
        out.push(p);
      } catch (e) {
        warn(`[경고] ${file}:${i + 1} 프록시 줄을 건너뜁니다 - ${e.message}`);
      }
    });
  return out;
}

/** Playwright launch 옵션용 객체 */
function toPlaywrightProxy(p) {
  if (!p) return undefined;
  const o = { server: p.server };
  if (p.username) o.username = p.username;
  if (p.password) o.password = p.password;
  return o;
}

/**
 * 아직 시도하지 않았고, 가능하면 직전 실행에 쓰지 않은 프록시를 무작위로 고릅니다.
 * @returns {object|null}
 */
function pickProxy(proxies, { triedKeys = new Set(), lastKey } = {}) {
  const untried = proxies.filter((p) => !triedKeys.has(p.key));
  if (!untried.length) return null;
  const preferred = untried.filter((p) => p.key !== lastKey);
  const pool = preferred.length ? preferred : untried;
  return pool[crypto.randomInt(pool.length)];
}

module.exports = { parseProxy, loadProxies, toPlaywrightProxy, pickProxy };
