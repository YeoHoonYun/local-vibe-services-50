# 로컬 모델이 만든 업무용 웹서비스 50개

PC 한 대에서 도는 로컬 언어 모델(Gemma 4 31B Q8_0, llama.cpp, RTX 3090 두 장)이 백엔드, 데이터베이스 스키마, 화면까지 서비스 하나를 통째로 작성한 결과입니다. 외부 AI 서비스는 쓰지 않았습니다.

목표 50개 중 **50개**가 자동 검사 28개를 모두 통과했습니다. 통과한 것만 올렸습니다.

전체 실험 설명과 다른 과제는 [local-vibe-coding](https://github.com/YeoHoonYun/local-vibe-coding)에 있습니다.

## 소개 영상

- 세로(쇼츠): [videos/services_intro_shorts.mp4](videos/services_intro_shorts.mp4)
- 가로: [videos/services_intro_wide.mp4](videos/services_intro_wide.mp4)

화면은 검사 때 찍힌 실제 캡처입니다. 효과음은 편집 단계에서 합성해 얹은 것입니다.

## 폴더

| 경로 | 내용 | 작성 |
|---|---|---|
| `services/NN/worker.mjs` | 백엔드 (웹 표준 Worker, `fetch` 핸들러) | 로컬 모델 |
| `services/NN/schema.sql` | 데이터베이스 스키마 (D1/SQLite) | 로컬 모델 |
| `services/NN/ui.html` | 화면 (외부 의존성 없는 단일 파일) | 로컬 모델 |
| `services/NN/desktop.png`, `mobile.png` | 검사 때 찍힌 화면 | 자동 검사 |
| `services/NN/receipt.json` | 통과 기록과 파일 해시 | 자동 검사 |
| `services/NN/THIRD_PARTY_NOTICES.txt` | 모델에게 보여 준 참고 코드의 출처와 라이선스 | 실행 도구 |
| `briefs/` | 서비스별 과제 설명 (이름, 항목, 상태 흐름) | 사람과 보조 도구 |
| `contract/CONTRACT.txt` | 모든 서비스에 공통으로 준 규칙 | 사람과 보조 도구 |

모델이 쓴 파일은 사람이 고치지 않았습니다. 검사에 실패하면 실패한 검사와 그 요구사항을 모델에게 돌려주고, 모델이 낸 문자열 치환 수정만 적용했습니다.

## 모든 서비스가 통과한 검사

레코드 저장·수정·삭제, 입력 검증(숫자 범위, 이메일, http/https 주소), 사용자별 데이터 분리(다른 사용자의 조회·수정·삭제는 404), 정해진 순서로만 바뀌는 상태 전환, 변경 이력, 검색과 페이지 나누기, 상태별 요약과 합계, CSV 내보내기, SQL 특수문자 처리, 재시작 후 데이터 유지, 화면에서 실제 등록·수정·삭제, 사용자 입력을 텍스트로만 표시, 320px 폭에서 넘치지 않음, 외부 요청 없음.

## 한계

- 검사 통과는 정해 둔 규칙대로 동작한다는 뜻입니다. 실제 운영에 쓸 수 있다는 보증이 아닙니다.
- 모델에게 요구사항을 알려 준 상태의 결과라 독립적인 성능 평가가 아닙니다. 막힐 때마다 규칙 문서를 더 구체적으로 고쳐 썼습니다.
- 50개가 같은 뼈대(레코드, 상태 흐름, 이력)를 공유합니다. 자동 검사가 가능하도록 일부러 맞춘 것입니다.
- 사용자 식별은 플랫폼이 넣어 주는 요청 헤더를 그대로 믿습니다. 로그인 기능은 없습니다.

## 서비스 목록

| 01 칸반 프로젝트 | 02 이슈 트래커 | 03 제품 로드맵 | 04 회의 액션 |
|---|---|---|---|
| [![](services/01/desktop.png)](services/01) | [![](services/02/desktop.png)](services/02) | [![](services/03/desktop.png)](services/03) | [![](services/04/desktop.png)](services/04) |

| 05 승인 결재 | 06 고객 CRM | 07 상담 티켓 | 08 영업 파이프라인 |
|---|---|---|---|
| [![](services/05/desktop.png)](services/05) | [![](services/06/desktop.png)](services/06) | [![](services/07/desktop.png)](services/07) | [![](services/08/desktop.png)](services/08) |

| 09 고객 온보딩 | 10 피드백 보드 | 11 문서 위키 | 12 블로그 CMS |
|---|---|---|---|
| [![](services/09/desktop.png)](services/09) | [![](services/10/desktop.png)](services/10) | [![](services/11/desktop.png)](services/11) | [![](services/12/desktop.png)](services/12) |

| 13 에디토리얼 캘린더 | 14 디지털 자산 목록 | 15 설문 관리 | 16 상품 재고 |
|---|---|---|---|
| [![](services/13/desktop.png)](services/13) | [![](services/14/desktop.png)](services/14) | [![](services/15/desktop.png)](services/15) | [![](services/16/desktop.png)](services/16) |

| 17 주문 관리 | 18 구매 발주 | 19 반품 요청 | 20 프로모션 코드 |
|---|---|---|---|
| [![](services/17/desktop.png)](services/17) | [![](services/18/desktop.png)](services/18) | [![](services/19/desktop.png)](services/19) | [![](services/20/desktop.png)](services/20) |

| 21 회의실 예약 | 22 상담 일정 | 23 이벤트 운영 | 24 교육 과정 |
|---|---|---|---|
| [![](services/21/desktop.png)](services/21) | [![](services/22/desktop.png)](services/22) | [![](services/23/desktop.png)](services/23) | [![](services/24/desktop.png)](services/24) |

| 25 시설 대여 | 26 장애 대응 | 27 변경 요청 | 28 릴리스 관리 |
|---|---|---|---|
| [![](services/25/desktop.png)](services/25) | [![](services/26/desktop.png)](services/26) | [![](services/27/desktop.png)](services/27) | [![](services/28/desktop.png)](services/28) |

| 29 상태 공지 | 30 작업 실행 기록 | 31 IT 자산 대장 | 32 라이선스 대장 |
|---|---|---|---|
| [![](services/29/desktop.png)](services/29) | [![](services/30/desktop.png)](services/30) | [![](services/31/desktop.png)](services/31) | [![](services/32/desktop.png)](services/32) |

| 33 공급업체 관리 | 34 계약 대장 | 35 비용 신청 | 36 멤버 디렉터리 |
|---|---|---|---|
| [![](services/33/desktop.png)](services/33) | [![](services/34/desktop.png)](services/34) | [![](services/35/desktop.png)](services/35) | [![](services/36/desktop.png)](services/36) |

| 37 토론 보드 | 38 커뮤니티 신고 | 39 이벤트 참가자 | 40 학습 진도 |
|---|---|---|---|
| [![](services/37/desktop.png)](services/37) | [![](services/38/desktop.png)](services/38) | [![](services/39/desktop.png)](services/39) | [![](services/40/desktop.png)](services/40) |

| 41 북마크 수집 | 42 데이터셋 카탈로그 | 43 실험 추적 | 44 품질 점검 |
|---|---|---|---|
| [![](services/41/desktop.png)](services/41) | [![](services/42/desktop.png)](services/42) | [![](services/43/desktop.png)](services/43) | [![](services/44/desktop.png)](services/44) |

| 45 API 목록 | 46 프롬프트 버전 | 47 모델 평가 기록 | 48 RAG 문서 카탈로그 |
|---|---|---|---|
| [![](services/45/desktop.png)](services/45) | [![](services/46/desktop.png)](services/46) | [![](services/47/desktop.png)](services/47) | [![](services/48/desktop.png)](services/48) |

| 49 에이전트 작업 큐 | 50 인수 테스트 관리 |
|---|---|
| [![](services/49/desktop.png)](services/49) | [![](services/50/desktop.png)](services/50) |

## 라이선스

모델이 작성한 코드는 MIT로 공개합니다. 참고 코드의 출처는 각 폴더의 `THIRD_PARTY_NOTICES.txt`에 있습니다.
