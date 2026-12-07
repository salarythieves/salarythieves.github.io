# Salary Thieves 길드 현황판

와우 포에버(KR · PvP) **Salary Thieves** 길드원의 레벨, 특성, 아이템 레벨, 전문기술, 착용 장비를
블리자드 API에서 3시간마다 자동으로 받아 웹페이지로 보여줍니다.

```
config.json                       길드 이름, 지역, 등급 이름, 부캐 묶기 등 설정
index.html                        현황판 웹페이지
scripts/update-roster.mjs         블리자드 API 수집 스크립트 (Node 22, 추가 설치 없음)
data/guild.json                   길드원 데이터 (처음엔 예시 데이터, 첫 갱신 때 실제 데이터로 바뀜)
data/events.json                  최근 변화 기록 (레벨업, 가입·탈퇴, 전문기술 300 달성 등)
.github/workflows/update-roster.yml   3시간마다 자동 수집 + 배포
```


데이터 출처: Blizzard Battle.net API (`profile-forever-kr`).
이 사이트는 팬이 만든 페이지이며 Blizzard Entertainment와 관련이 없습니다.
