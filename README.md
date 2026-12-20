# 🏖️ 방학플래너 (Vacation Planner)

👉 https://vacation.moonsunezip.com

초등학생을 위한 **여름방학 생활계획표 만들기** 웹앱입니다.
설치 없이 HTML 파일 하나로 동작하며, 입력한 내용은 브라우저에 자동 저장됩니다.
선생님이 **우리 반 QR 방**을 만들면 학생들이 QR로 들어와 번호를 고르고 쓴 계획표가 선생님께 모이고, 선생님은 반 전체를 zip으로 한 번에 저장할 수 있습니다.

> made by **문수네집** · [moonsune.zip](https://moonsune-zip.vercel.app/) · [Instagram @moonsune.zip](https://www.instagram.com/moonsune.zip/)

## ✨ 주요 기능

- **🎯 방학 목표 정하기** — 공부·몸마음·도전 목표를 "무엇을/왜/어떻게"로 구체화하고 나의 다짐까지
- **🪣 버킷리스트** — 방학 동안 해보고 싶은 일을 모으고 하나씩 체크
- **🕐 하루 시간표** — 30분 단위 원형 24시간 시계로 하루 계획을 시각화
- **⚖️ 하루 균형 점검** — 공부·운동·놀이·가족·휴식·생활 비율을 자동 분석해 코칭
- **✅ 습관 달력** — 방학식·개학 날짜를 넣으면 주차마다 날짜·요일이 자동 표시, 주차가 많아도 인쇄 한 페이지에 맞춤
- **🖨️ 저장 방법 선택** — `인쇄하기`를 누르면 **프린트 / PDF 저장 / 사진 저장** 중 선택 (3페이지 전체)
- **🏖️ 여름 테마 인쇄 디자인** — (1) 하루 시간표 (2) 목표+버킷리스트 (3) 습관 달력, SVG 일러스트(파도·태양·야자수·수박 등)
- **💾 자동 저장** — localStorage 기반. 혼자 쓸 때는 외부 서버 전송 없음
- **🏫 우리 반 QR 방** — 선생님이 방을 만들면 QR·방 코드가 나오고, 학생은 번호를 골라 계획표를 씀(몇 초 뒤 자동 저장). 선생님 화면에서 번호별 저장 현황을 10초마다 보고, **zip으로 저장**하면 `전체보기.html`(한 번에 인쇄) + `학생별/03번 김하늘.html` 이 담김. 학생 이름은 서버로 가지 않고, 선생님이 넣은 명렬표로 zip을 만들 때만 붙음. **방은 만든 뒤 24시간이 지나면 서버에서 저절로 지워짐**
- **🚪 첫 화면** — 「선생님으로 들어가기」(QR 방 만들기 · 저장한 zip 올리기) / 「학생으로 들어가기」(방 코드 다섯 글자 입력) / 「방 없이 혼자 계획표 쓰기」. 학생이 QR(`?room=코드`)로 들어오면 첫 화면 없이 바로 번호 고르기 → 계획표
- **📂 저장한 zip 올리기** — zip 안의 `자료/vacation-data.json`(번호별 계획표 + 명렬표 이름)을 읽어 **새 방**을 만든다. 서버로는 이름을 뺀 계획표만 가고, 이름은 선생님 기기의 명렬표로만 되살린다. 학생은 새 QR로 들어와 자기 번호를 고르면 쓰던 계획표를 이어 씀

## 🚀 사용 방법

1. `index.html`(또는 `방학성장계획표.html`)을 브라우저로 엽니다.
2. 이름·학교·학년 등을 입력하고 활동을 넣으면 원형 계획표가 완성됩니다.
3. `인쇄하기`로 예쁜 3페이지 계획표를 출력하세요.

## 🛠️ 기술

- 순수 HTML/CSS/JavaScript (빌드 불필요)
- Canvas API로 원형 시계 렌더링
- 외부 의존성: Google Fonts, jsPDF, html2canvas, qrcode-generator (모두 CDN)

## 🏫 우리 반 방 서버 (`server/`)

- **대표 주소는 `https://vacation.moonsunezip.com`** (홈서버가 화면과 `/api` 를 함께 보낸다). 학생 QR 도 늘 이 주소로 나온다.
- 예전 버셀 주소(`vacationplanner-xi.vercel.app`)는 그대로 둔다. 혼자 쓰던 계획표가 주소마다 따로 저장되어, 넘기면 그동안 쓰던 계획표가 안 보이기 때문이다. 버셀 화면에서도 방을 만들 수 있고(`/api` 는 CORS 로 그 주소만 허락), 이때도 QR 은 문수네집 주소로 나온다.
- 데이터 등급: **임시**. PostgreSQL `UNLOGGED` 테이블 `vacation_rooms`, `vacation_plans`. 방을 만든 뒤 24시간이 지나면 닫히고, 10분마다 도는 정리에서 지움(학생 계획표는 방과 함께 지워짐). 선생님은 「방 지금 지우기」로 바로 지울 수 있음.
- 서버에 가는 것: 방 코드·학생 수·번호·이름을 뺀 계획표·기기 식별값·선생님 열쇠의 해시값·시각. 이름(`childName`)은 화면과 서버 양쪽에서 뺀다.
- 의존성은 `pg` 하나. 시험과 로컬 실행은 `@electric-sql/pglite`(메모리 DB)로 돈다.

```powershell
npm install
npm test          # 서버 시험 3개
npm start         # http://127.0.0.1:3096 (PG_ENV_FILE 이 없으면 메모리 DB)
```

| 환경변수 | 뜻 |
|---|---|
| `PORT` | 기본 3096 |
| `HOST` | 기본 127.0.0.1 (0.0.0.0 으로 열지 않는다) |
| `PG_ENV_FILE` | `DATABASE_URL` 이 든 env 파일 경로(저장소에 넣지 않는다) |
| `NODE_ENV=production` | DB 연결이 없으면 켜지지 않는다 |

### 서버 노트북에 붙이기 (코드룰 4-1, 서버 노트북에서)

1. `C:\homeserver\apps\vacationplanner` 에 clone, `npm ci`
2. `ecosystem.config.js` 에 `vacationplanner` 항목: `script: server/index.mjs`, `PORT=3096`, `HOST=127.0.0.1`, `NODE_ENV=production`, `PG_ENV_FILE=C:\homeserver\secrets\postgres.env`
3. cloudflared ingress·DNS: `vacation.moonsunezip.com` → `http://127.0.0.1:3096`
4. `auto-deploy.ps1`, `watchdog.ps1`, 서버 모니터 목록에 추가하고 `/health` 확인

## 📄 라이선스

문수네집 무료 나눔 자료입니다.
