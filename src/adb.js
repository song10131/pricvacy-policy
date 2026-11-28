'use strict';
/**
 * USB 로 연결된 안드로이드 폰을 adb(구글 공식 Android platform-tools)로 조작합니다.
 * 휴대폰 테더링으로 인터넷을 쓰는 PC 에서, 폰의 비행기모드(또는 모바일 데이터)를 껐다 켜서
 * 통신사로부터 새 IP 를 받아오는 데 씁니다.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const EXE = process.platform === 'win32' ? 'adb.exe' : 'adb';

function runAdb(adbPath, args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    execFile(adbPath, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr || ''}`.trim();
      if (err) {
        err.output = out;
        return reject(err);
      }
      resolve(out);
    });
  });
}

/** adb 실행 파일 찾기: --adb-path → 환경변수 ADB_PATH → tools/platform-tools → PATH */
async function findAdb(explicit) {
  const bundled = path.join(ROOT, 'tools', 'platform-tools', EXE);
  const candidates = [explicit, process.env.ADB_PATH, bundled, EXE].filter(Boolean);
  for (const c of candidates) {
    if (c !== EXE && !fs.existsSync(c)) continue;
    try {
      await runAdb(c, ['version'], 15000);
      return c;
    } catch {
      /* 다음 후보 */
    }
  }
  return null;
}

/** adb devices 결과: [{ serial, state }] (state: device | unauthorized | offline | ...) */
async function listDevices(adbPath) {
  const out = await runAdb(adbPath, ['devices'], 30000);
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('*') && !l.startsWith('List of devices'))
    .map((l) => {
      const [serial, ...rest] = l.split(/\s+/);
      return { serial, state: rest.join(' ') };
    });
}

class Phone {
  constructor(adbPath, serial) {
    this.adbPath = adbPath;
    this.serial = serial;
    this.model = '';
    this.android = '';
    this.method = null; // 'airplane' | 'data'
  }

  shell(args, timeoutMs = 20000) {
    return runAdb(this.adbPath, ['-s', this.serial, 'shell', ...args], timeoutMs);
  }

  async init(preferredMethod = 'auto') {
    this.model = (await this.shell(['getprop', 'ro.product.model']).catch(() => '')) || '알 수 없는 기기';
    this.android = await this.shell(['getprop', 'ro.build.version.release']).catch(() => '');
    if (preferredMethod === 'airplane' || preferredMethod === 'auto') {
      if (await this.airplaneSupported()) this.method = 'airplane';
      else if (preferredMethod === 'airplane') {
        throw new Error('이 폰은 adb 로 비행기모드를 바꿀 수 없습니다 (안드로이드 11 이상 필요). --adb-method data 로 실행해 보세요.');
      }
    }
    if (!this.method) this.method = 'data';
    return this;
  }

  get label() {
    return `${this.model}${this.android ? ` (Android ${this.android})` : ''}`;
  }

  get methodLabel() {
    return this.method === 'airplane' ? '비행기모드 전환' : '모바일 데이터 전환';
  }

  async airplaneSupported() {
    const out = await this.shell(['cmd', 'connectivity', 'airplane-mode']).catch(() => '');
    return /^(enabled|disabled)\b/im.test(out);
  }

  async airplaneState() {
    const out = await this.shell(['cmd', 'connectivity', 'airplane-mode']).catch(() => '');
    return /^enabled\b/im.test(out);
  }

  /** 폰 와이파이가 켜져 있으면 테더링이 와이파이로 나가서 IP 가 안 바뀌므로 끕니다. */
  async ensureWifiOff() {
    const on = (await this.shell(['settings', 'get', 'global', 'wifi_on']).catch(() => '0')).trim() === '1';
    if (!on) return false;
    await this.shell(['cmd', 'wifi', 'set-wifi-enabled', 'disabled']).catch(() => this.shell(['svc', 'wifi', 'disable']));
    return true;
  }

  /** 네트워크 끊기 (비행기모드 켜기 또는 모바일 데이터 끄기) */
  async disconnect() {
    if (this.method === 'airplane') {
      await this.shell(['cmd', 'connectivity', 'airplane-mode', 'enable']);
      if (!(await this.airplaneState())) throw new Error('폰 비행기모드를 켜지 못했습니다');
    } else {
      await this.shell(['svc', 'data', 'disable']);
    }
  }

  /** 네트워크 다시 연결 */
  async reconnect() {
    if (this.method === 'airplane') {
      await this.shell(['cmd', 'connectivity', 'airplane-mode', 'disable']);
    } else {
      await this.shell(['svc', 'data', 'enable']);
    }
  }

  /** USB 테더링이 꺼졌을 때 다시 켜기 시도 (기기에 따라 안 될 수 있음) */
  async restartUsbTethering() {
    for (const fn of ['rndis', 'ncm']) {
      const out = await this.shell(['svc', 'usb', 'setFunctions', fn]).catch((e) => e.output || 'error');
      if (!/error|unknown|invalid|exception/i.test(out)) return true;
    }
    return false;
  }
}

/**
 * 연결된 폰을 찾습니다.
 * @returns {{phone?: Phone, problem?: 'none'|'unauthorized'|'offline', devices: object[]}}
 */
async function connectPhone(adbPath, { serial, method } = {}) {
  const devices = await listDevices(adbPath);
  const pool = serial ? devices.filter((d) => d.serial === serial) : devices;
  const ready = pool.find((d) => d.state === 'device');
  if (ready) return { phone: await new Phone(adbPath, ready.serial).init(method), devices };
  if (pool.some((d) => d.state === 'unauthorized')) return { problem: 'unauthorized', devices };
  if (pool.length) return { problem: 'offline', devices };
  return { problem: 'none', devices };
}

module.exports = { findAdb, listDevices, connectPhone, Phone };
