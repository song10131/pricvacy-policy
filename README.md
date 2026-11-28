# ad-monitor: 광고 노출 모니터링

프로그램을 실행할 때마다 **다른 IP, 새 쿠키, 다른 브라우저 정보**를 가진 "처음 방문한 사용자"로
대상 페이지를 열고, 어떤 광고가 노출되는지 기록합니다.

| 항목 | 매 실행마다 바뀌는 방식 | 확인 방법 |
|---|---|---|
| **IP** | `config/proxies.txt`에서 **직전 실행과 다른 프록시**를 무작위로 선택. 실제 출구 IP를 조회해서 직전 IP와 같거나 연결이 안 되면 다른 프록시로 자동 재시도 | 리포트의 `identity.ip`, `ipChangedFromLastRun` |
| **쿠키** | 저장된 상태가 전혀 없는 새 브라우저 프로필로 시작(쿠키·localStorage·캐시 모두 비어 있음). 사이트와 광고망이 새 식별 쿠키를 발급함 | `cookies.sameAsLastRunCount`: 직전 실행과 값이 같은 식별자형 쿠키 수 (정상이면 0) |
| **브라우저 정보** | UA(Chrome/Edge, Windows/macOS/Linux/Android), 화면 크기, 픽셀 비율, 모바일/터치 여부, 다크모드를 실제로 있는 조합으로 새로 생성. 직전 실행과 같은 조합이면 다시 생성 | `identity.profile`, `profileChangedFromLastRun` |

광고는 **클릭하지 않습니다.** 광고 요청, 광고 슬롯 위치와 크기, 광고 스크린샷, 광고 프레임 안 링크에서 뽑은
광고주 랜딩 URL을 **읽기만** 합니다.

## 설치

Node.js 18 이상이 필요합니다.

```bash
npm install
```

```bash
npx playwright install chromium
```

## 설정

1. **모니터링할 URL**: `config/urls.txt`에 한 줄에 하나씩 적습니다. 명령행에 URL을 직접 줘도 됩니다.
2. **프록시 (IP 변경용)**: 예시 파일을 복사해서 실제 프록시를 넣습니다.

   ```bash
   cp config/proxies.example.txt config/proxies.txt
   ```

   지원 형식: `http://아이디:비번@호스트:포트`, `호스트:포트`, `호스트:포트:아이디:비번`, `socks5://호스트:포트`
   - 프록시가 여러 개면 실행할 때마다 직전과 다른 것을 씁니다.
   - 요청마다 IP가 바뀌는 **회전형(rotating) 게이트웨이**라면 주소 한 줄만 넣으면 됩니다.
   - `config/proxies.txt`는 `.gitignore`에 들어 있어 커밋되지 않습니다. 비밀번호는 로그와 리포트에 `***`로 가려서 남깁니다.
3. **광고 도메인 목록**: `config/ad-domains.txt`. Google, 네이버, 카카오, 모비온, 데이블 등이 기본으로 들어 있고, 필요에 맞게 추가하면 됩니다.

## 실행

```bash
node src/monitor.js
```

```bash
node src/monitor.js https://news.example.co.kr/
```

서로 다른 신원으로 5번, 10분 간격으로 실행:

```bash
node src/monitor.js --runs 5 --interval 600
```

모바일만, 프록시가 없으면 실행하지 않음 (IP 변경을 반드시 보장):

```bash
node src/monitor.js --device mobile --require-proxy
```

전체 옵션은 `node src/monitor.js --help`로 볼 수 있습니다.

### 콘솔 출력 예

```
=== 실행 #2  (20261128-123342-b4fd) ===
IP        : 10.0.0.1  (직전: 10.0.0.2 → 변경됨)
프록시    : http://127.0.0.1:8201
브라우저  : Windows / Chrome 158 / 1366x651 @1x / light
UA        : Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36
페이지    : https://news.example.co.kr/ ...
            → 광고요청 52건, 광고슬롯 4개, 광고프레임 6개
쿠키      : 34개 (식별자형 20개, 직전 실행과 같은 값 0개)
결과      : output/20261128-123342-b4fd/report.json
```

## 결과물

```
output/
  history.jsonl                 실행마다 한 줄 요약 (시간, IP, 브라우저, 쿠키 수, 광고 수)
  <실행ID>/
    report.json                 상세 리포트
    page-1.png                  페이지 전체 스크린샷
    page-1-ad-1.png ...         광고 슬롯별 스크린샷
.state/last-run.json            직전 실행 정보 (IP, 프록시/프로필 해시, 쿠키 해시). "직전과 다르게"를 판정하는 데 씀
```

`report.json` 주요 항목:
- `identity`: 이번 실행의 IP, 프록시, 브라우저 프로필, 직전 대비 변경 여부
- `pages[].adHosts`: 광고 도메인별 요청 수
- `pages[].adSlots`: 광고 슬롯 태그, id, 위치, 크기, 스크린샷 파일명
- `pages[].adFrames[].landings`: 광고 프레임 안 링크에서 추출한 광고주 랜딩 URL (`adurl=` 파라미터 등을 풀어서 표시)
- `cookies`: 받은 쿠키 목록(값은 앞부분과 해시만 표시), 직전 실행과 값이 같은 쿠키

## 한계와 주의사항

- **IP는 프록시가 있어야 바뀝니다.** 프록시가 없으면 경고를 띄우고 쿠키와 브라우저 정보만 바꿔서 실행합니다.
  (`--require-proxy`를 주면 실행하지 않음)
- **프록시 지역에 맞춰 `--locale` / `--timezone`을 설정하세요.** 기본값은 `ko-KR` / `Asia/Seoul`입니다.
  해외 프록시에 한국 시간대를 쓰면 지역 타깃 광고가 실제 사용자와 다르게 나올 수 있습니다.
- Chromium 제약 때문에 **아이디/비밀번호가 있는 SOCKS 프록시는 쓸 수 없습니다.** http 프록시를 쓰세요.
- 광고망의 제3자 쿠키는 브라우저 정책(SameSite 등)에 따라 저장되지 않을 수 있습니다.
- 브라우저 정보는 Playwright의 표준 기기 에뮬레이션(UA, 화면, 픽셀 비율, 터치, 언어, 시간대) 수준입니다.
  봇 탐지를 우회하는 도구가 아니므로, 일부 광고망은 자동화 브라우저에 광고를 다르게 내보내거나 내보내지 않을 수 있습니다.
- 이 도구는 **노출 확인용**입니다. 바뀐 IP와 쿠키로 광고를 클릭하거나 노출 수를 부풀리면 부정클릭(광고 사기)이 됩니다.
  광고 플랫폼 약관 위반이고 법적 책임이 생길 수 있으므로 그런 기능은 넣지 않았습니다.
- 대상 사이트의 이용약관을 지키고, `--interval`로 실행 빈도를 적당히 유지하세요.

## 파일 구성

```
src/monitor.js      실행기 (옵션 처리, 세션 생성, IP 확인, 페이지 방문, 리포트 저장)
src/fingerprint.js  브라우저 프로필 생성
src/proxy.js        프록시 목록 파싱과 선택
src/adDetect.js     광고 요청, 슬롯, 프레임, 랜딩 URL 수집
config/             URL, 프록시 예시, 광고 도메인 목록
```
