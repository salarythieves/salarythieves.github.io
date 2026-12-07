# Salary Thieves 길드 현황판

와우 포에버(KR · PvP) **Salary Thieves** 길드원의 레벨, 특성, 아이템 레벨, 전문기술, 착용 장비를
블리자드 API에서 3시간마다 자동으로 받아 웹페이지로 보여줍니다.
GitHub Actions와 GitHub Pages만 사용하므로 무료로 운영할 수 있습니다.

```
config.json                       길드 이름, 지역, 등급 이름, 부캐 묶기 등 설정
index.html                        현황판 웹페이지
scripts/update-roster.mjs         블리자드 API 수집 스크립트 (Node 22, 추가 설치 없음)
data/guild.json                   길드원 데이터 (처음엔 예시 데이터, 첫 갱신 때 실제 데이터로 바뀜)
data/events.json                  최근 변화 기록 (레벨업, 가입·탈퇴, 전문기술 300 달성 등)
.github/workflows/update-roster.yml   3시간마다 자동 수집 + 배포
```

---

## 처음 설정하기 (약 15분)

### 1. 블리자드 API 키 만들기

1. <https://develop.battle.net> 에 배틀넷 계정으로 로그인합니다.
2. **API Access → Create Client** 를 누릅니다.
3. 입력값
   - **Client Name**: 아무 이름 (예: `salary-thieves-roster`)
   - **Redirect URLs**: 비워 둡니다.
   - **Service URL**: `I do not have a service URL` 체크 (나중에 GitHub Pages 주소로 바꿔도 됩니다)
   - **Intended Use**: `Guild roster page for my WoW Forever guild. Data refreshed every 3 hours by GitHub Actions.`
4. 만들어진 **Client ID** 와 **Client Secret** 을 복사해 둡니다. Secret은 다른 사람에게 보여주지 마세요.

### 2. GitHub 저장소 만들기

1. GitHub에서 **New repository** 를 누릅니다.
2. 이름 예: `salary-thieves-roster` / 공개 범위: **Public** (무료 GitHub Pages는 공개 저장소에서 동작)
3. **Create repository** 를 누릅니다.

> 공개 저장소여도 API Secret은 4단계의 Secrets에 저장되므로 노출되지 않습니다.
> 저장소에 올라가는 것은 페이지 코드와 길드원 정보(전투정보실에 이미 공개된 내용)뿐입니다.

### 3. GitHub Pages 켜기

저장소 **Settings → Pages → Build and deployment → Source** 를 **GitHub Actions** 로 바꿉니다.

### 4. API 키 등록하기

저장소 **Settings → Secrets and variables → Actions → New repository secret** 에서 두 개를 만듭니다.

| Name | Secret |
| --- | --- |
| `BLIZZARD_CLIENT_ID` | 1단계의 Client ID |
| `BLIZZARD_CLIENT_SECRET` | 1단계의 Client Secret |
| `DISCORD_WEBHOOK_URL` (선택) | 디스코드 채널 웹후크 주소. 넣으면 60레벨 달성·가입·전문기술 300 소식을 채널에 올려 줍니다 |

### 5. 파일 올리기

1. 받은 zip 파일의 압축을 풉니다.
2. 저장소 첫 화면의 **uploading an existing file** (또는 **Add file → Upload files**)을 누르고,
   압축을 푼 폴더 **안의 내용 전부**를 끌어다 놓은 뒤 **Commit changes** 를 누릅니다.

> **주의: `.github` 폴더가 꼭 올라가야 합니다.** 이름이 점(.)으로 시작해서 숨김 폴더로 보일 수 있습니다.
> - macOS Finder: `Cmd + Shift + .` 을 누르면 보입니다.
> - Windows 탐색기: 보기 → 숨긴 항목 체크
>
> 그래도 안 올라가면 **Add file → Create new file** 에서 파일 이름 칸에
> `.github/workflows/update-roster.yml` 을 그대로 입력하고, 그 파일 내용을 붙여 넣어 저장하면 됩니다.

### 6. 첫 실행

파일을 올리면 자동으로 한 번 실행됩니다. 직접 실행하려면 **Actions 탭 → 길드 현황 갱신 → Run workflow** 를 누릅니다.
1~2분 뒤 초록색 체크가 뜨면 아래 주소로 접속합니다.

```
https://<GitHub 아이디>.github.io/salary-thieves-roster/
```

이 주소를 길드원에게 공유하면 됩니다. 이후에는 3시간마다 알아서 갱신됩니다.

### 7. 길드 공지 (중요)

배틀넷 개인정보 설정에서 공개가 꺼져 있는 캐릭터는 API가 정보를 주지 않아 **"정보 비공개"** 로 표시됩니다.
길드원에게 다음 설정을 켜 달라고 안내하세요.

> Battle.net 계정 관리 → 개인정보 → 게임 데이터 및 프로필 → **커뮤니티 사이트 및 앱** 공개 켜기

또한 캐릭터는 **10레벨 이상**이고 **한 번 이상 접속을 종료**해야 API에 나타납니다.
장비와 전문기술은 각 캐릭터가 **마지막으로 접속을 종료한 시점** 기준입니다.

---

## 설정 바꾸기 (`config.json`)

GitHub에서 `config.json` 을 열고 연필 아이콘으로 고친 뒤 저장하면 다음 실행부터 반영됩니다.

- **`rankNames`**: 길드 등급 이름. API는 등급을 숫자로만 줍니다 (0 = 길드장, 숫자가 클수록 아래 등급).
  게임 안의 등급 이름에 맞게 고치세요.
  ```json
  "rankNames": { "0": "길드장", "1": "부길드장", "2": "공대장", "3": "정예", "4": "길드원", "5": "신입" }
  ```
- **`alts`**: 부캐 묶기. `"부캐 주소": "본캐 주소"` 형태입니다. 주소는 `이름-성` (예: `하늘결-은빛숲`).
  묶으면 목록에 "부캐" 표시와 "부캐 숨기기" 옵션이 생깁니다.
  ```json
  "alts": { "별무리-하늘섬": "하늘결-은빛숲" }
  ```
- **`guildSlug`**: 길드 주소. 길드 이름을 소문자로 바꾸고 띄어쓰기를 `-` 로 바꾼 값입니다 (`salary-thieves`).
- **`armoryUrl`**: 전투정보실 링크 형식. 블리자드가 주소 형식을 바꾸면 여기만 고치면 됩니다.
- **갱신 주기**: `.github/workflows/update-roster.yml` 의 `cron` 값과 `config.json` 의 `refreshHours` 를 함께 바꿉니다.
  (예: 2시간마다 → `'17 */2 * * *'`, `"refreshHours": 2`)

---

## 문제 해결

| 증상 | 원인과 해결 |
| --- | --- |
| Actions 실행이 빨간 X, `토큰 발급 실패` | Secrets의 Client ID / Secret 이름이나 값이 틀렸습니다. 4단계를 다시 확인하세요. |
| `길드를 찾지 못했습니다` | `config.json` 의 `guildSlug` 철자 확인. 길드가 실제로 KR 지역에 있는지 확인하세요. |
| 일부 길드원이 "정보 비공개" | 7단계의 개인정보 설정이 꺼져 있습니다. |
| 아이템 아이콘이 처음엔 일부만 보임 | 아이콘은 실행마다 최대 400개씩 받아 저장합니다. 몇 번 갱신되면 채워집니다. |
| 페이지 위에 "갱신 지연" 표시 | 예약 실행이 멈췄습니다. Actions 탭에서 실행 기록을 확인하세요. 저장소에 60일 동안 활동이 없으면 GitHub가 예약 실행을 멈출 수 있습니다. 그때는 Actions 탭의 **Enable workflow** 를 누르세요. |
| 페이지가 안 열림 (404) | 3단계에서 Pages Source를 **GitHub Actions** 로 바꿨는지, 첫 실행이 성공했는지 확인하세요. |
| 특성·전문기술이 비어 있음 | 포에버 API는 아직 공식 문서가 없어 응답 형식이 바뀔 수 있습니다. 실행 기록(로그)을 첨부해 문의하세요. |

## 내 컴퓨터에서 직접 실행하기 (선택)

Node.js 22 이상이 필요합니다.

```bash
BLIZZARD_CLIENT_ID=... BLIZZARD_CLIENT_SECRET=... node scripts/update-roster.mjs
python3 -m http.server 8000   # 그다음 http://localhost:8000 접속
```

---

데이터 출처: Blizzard Battle.net API (`profile-forever-kr`).
이 사이트는 팬이 만든 페이지이며 Blizzard Entertainment와 관련이 없습니다.
