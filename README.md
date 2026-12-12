# g2-duet-agent

Even Realities G2 안경의 **Even AI > 사용자 지정 에이전트(Custom Agent)** 에 연결하는 서버입니다.
Netlify에서 돌아가므로 노트북을 켜 둘 필요가 없습니다. 답은 Anthropic Claude가 한국어로 짧게 만듭니다.

## 동작

| 경로 | 설명 |
|---|---|
| `GET /v1/models` | `{"object":"list","data":[{"id":"openclaw",...}]}` |
| `POST /v1/chat/completions` | OpenAI 형식. 답은 `choices[0].message.content` |

- 두 경로 모두 `Authorization: Bearer <AGENT_TOKEN>` 이 필요합니다. 토큰이 없거나 틀리면 401을 돌려줍니다.
- Even 앱은 마지막 메시지만 보냅니다. 서버가 대화 기록을 **Netlify Blobs** 에 저장해 대화가 이어집니다.
  - 6시간 동안 말이 없으면 새 대화로 시작합니다. 최근 20번의 질문·답만 기억합니다.
  - 안경에 **"새 대화"**, **"초기화"**, **"리셋"** 이라고 말하면 바로 새 대화로 시작합니다.
- `stream: true` 요청이 오면 OpenAI SSE 형식으로 답합니다. 그 밖에는 `application/json` 으로 답합니다.
- Claude 쪽 오류(키 오류, 크레딧 부족 등)도 HTTP 200으로 돌려주고, 이유를 한 줄로 안경에 띄웁니다.

## 환경변수 (Netlify > Site configuration > Environment variables)

| 이름 | 필수 | 값 |
|---|---|---|
| `ANTHROPIC_API_KEY` | 예 | Anthropic 콘솔에서 만든 API 키 |
| `AGENT_TOKEN` | 예 | 직접 정한 긴 무작위 문자열. Even 앱의 Token 칸에도 같은 값을 넣습니다 |
| `AGENT_MODEL` | 아니오 | 기본값 `claude-opus-5-5`. 더 싸게 쓰려면 `claude-sonnet-5-5` 또는 `claude-haiku-5-5` |
| `AGENT_EFFORT` | 아니오 | 기본값 `low` (가장 빠름). 더 깊게 생각하게 하려면 `medium` / `high` |
| `HISTORY_TTL_MINUTES` | 아니오 | 기본값 `360`. 이 시간 동안 말이 없으면 새 대화로 시작 |
| `MAX_HISTORY_TURNS` | 아니오 | 기본값 `20`. 기억할 질문·답 수 |

키와 토큰은 코드나 채팅에 적지 말고 Netlify에만 넣으세요.

## 시험 (배포 후)

```bash
HOST=https://<사이트이름>.netlify.app
TOKEN=<AGENT_TOKEN 값>

curl -s "$HOST/v1/models" -H "Authorization: Bearer $TOKEN"

curl -s "$HOST/v1/chat/completions" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "x-openclaw-agent-id: main" \
  -d '{"model":"openclaw","messages":[{"role":"user","content":"안녕, 넌 누구야?"}]}'
```

## 파일

- `netlify/functions/agent.mts`: 서버 코드 전체 (두 경로, 인증, 대화 기록, Claude 호출)
- `netlify.toml`: Netlify 설정
- `public/index.html`: 사이트 첫 화면 안내문 (기능 없음)
