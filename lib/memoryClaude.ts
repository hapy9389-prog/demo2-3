import Anthropic from "@anthropic-ai/sdk";
import { Character, Message } from "@/types";
import { StoryMessage } from "@/types/story";

// Shared Memory 추출 전용 Claude 호출. lib/claude.ts(schedule_reminder tool이 걸려 있는
// Chat Mode 파일)를 import하지 않고, lib/storyClaude.ts와 동일한 방식으로 Anthropic 클라이언트
// 초기화를 독립적으로 복제한다 — 이 추출 호출이 기존 Reminder/Chat 응답 호출·응답 루프와
// 물리적으로 완전히 분리된 별도 코드 경로임을 보장하기 위한 의도적 선택이다.

const MEMORY_MODEL = process.env.ANTHROPIC_MEMORY_MODEL || "claude-sonnet-5";
// 강제 tool_choice로 extract_memories만 호출하게 해도, 최대 5개 항목(각각 최대 300자 한국어
// 문장 + importance)을 JSON으로 구성하려면 500 토큰으로는 실제로 잘릴 수 있음을 실측으로
// 확인했다(stop_reason: "max_tokens", input: {}). 여유 있게 잡는다.
const MEMORY_MAX_TOKENS = 1024;

/** Chat 쪽 extraction 트리거 주기 — 해당 캐릭터의 user 메시지 개수가 이 배수일 때만 실행한다. */
export const CHAT_MEMORY_EXTRACTION_INTERVAL = 4;
/** Story 쪽 증분 extraction 트리거 주기 — guest slot당 미처리 구간의 user 메시지 개수 기준. */
export const STORY_MEMORY_TURN_INTERVAL = 8;

let client: Anthropic | null = null;

function getClient(): Anthropic {
  if (client) return client;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY가 설정되지 않았습니다. .env.local에 키를 넣어주세요.");
  }
  client = new Anthropic({ apiKey });
  return client;
}

const extractMemoriesTool: Anthropic.Tool = {
  name: "extract_memories",
  description:
    "주어진 대화/이야기 구간에서, 나중에 다시 참고할 가치가 있는 중요한 사실이나 사건만 " +
    "뽑아낸다. 사소한 인사말, 감탄사, 일상적인 맞장구는 절대 포함하지 않는다. 최대 5개까지만 " +
    "뽑고, 정말 중요한 것이 없으면 빈 배열을 반환해도 된다.",
  input_schema: {
    type: "object",
    properties: {
      memories: {
        type: "array",
        maxItems: 5,
        items: {
          type: "object",
          properties: {
            content: {
              type: "string",
              description:
                "한국어 한 문장, 자기완결적으로(대명사만으로는 무슨 뜻인지 알 수 없게 쓰지 않는다).",
            },
            importance: {
              type: "integer",
              description: "1(사소함)~5(매우 중요함) 정수.",
            },
          },
          required: ["content", "importance"],
        },
      },
    },
    required: ["memories"],
  },
};

interface ExtractedMemoryItem {
  content: string;
  importance: number;
}

/**
 * 응답이 max_tokens에 걸려 잘렸으면 tool_use.input이 불완전(최악의 경우 완전히 빈 객체
 * {})할 수 있다 — 이걸 "정말 중요한 게 없어서 빈 배열을 반환했다"와 구분하지 않고 그대로
 * 파싱하면, 실제로는 잘려서 유실된 응답을 "성공적으로 처리했지만 0개"로 착각하게 된다.
 * Story 쪽에서는 이 착각이 "커서를 전진시켜 그 구간을 영영 재시도하지 않는" 실질적 데이터
 * 유실로 이어지므로, 잘린 응답은 실패로 취급해 호출부의 try/catch가 재시도하게 한다.
 */
function assertNotTruncated(response: Anthropic.Message): void {
  if (response.stop_reason === "max_tokens") {
    throw new Error("[memoryClaude] extraction 응답이 max_tokens로 잘렸습니다(재시도 필요)");
  }
}

function parseExtractedMemories(response: Anthropic.Message): ExtractedMemoryItem[] {
  assertNotTruncated(response);
  const toolUse = response.content.find(
    (block): block is Anthropic.ToolUseBlock => block.type === "tool_use" && block.name === "extract_memories"
  );
  if (!toolUse) return [];

  const input = toolUse.input as { memories?: unknown };
  if (!Array.isArray(input.memories)) return [];

  const items: ExtractedMemoryItem[] = [];
  for (const raw of input.memories) {
    if (typeof raw !== "object" || raw === null) continue;
    const { content, importance } = raw as Record<string, unknown>;
    if (typeof content !== "string") continue;
    const trimmed = content.trim();
    if (!trimmed) continue;
    const clampedImportance = Math.min(5, Math.max(1, Math.round(Number(importance) || 1)));
    items.push({ content: trimmed.slice(0, 300), importance: clampedImportance });
  }
  return items.slice(0, 5);
}

// 두 추출 프롬프트(Chat/Story) 공통으로 반드시 지켜야 하는 안전 지시. "기억하지 마" 같은
// 명시적 요청 존중과 민감정보 제외는 이번 MVP에서도 프롬프트 지시 수준으로 강하게 넣는다
// (별도 정규식 감지기나 실시간 forget UI는 만들지 않음 — 리마인더처럼 실제 부작용이 없는
// 콘텐츠 특성상 수용 가능한 트레이드오프로 취급한다).
const MEMORY_SAFETY_RULES = `
- 사용자가 "기억하지 마", "잊어줘", "저장하지 마", "이건 비밀로 해줘" 등으로 명시적으로 요청한
  내용은 그 표현이 붙은 문장이든 그 근처 맥락이든 절대 memory로 추출하지 않는다.
- 건강, 금융/자산, 주소, 연락처 같은 민감정보는 사용자가 별도로 막지 않아도 추출하지 않는다.
`.trim();

/**
 * Chat 전용 추출. app/api/chat/route.ts에서 기존 Reminder 파이프라인이 전부 끝나고
 * responseBody가 확정된 뒤에만 호출해야 한다(트리거 판정 위치는 route.ts, 실제 호출은 여기).
 */
export async function extractMemoryFromChat(
  character: Character,
  recentMessages: Message[]
): Promise<ExtractedMemoryItem[]> {
  if (recentMessages.length === 0) return [];
  const anthropic = getClient();

  const transcript = recentMessages
    .map((m) => `${m.role === "user" ? "사용자" : character.name}: ${m.content}`)
    .join("\n");

  const system = `당신은 채팅 대화 로그에서 "${character.name}"가 사용자에 대해 나중에도 기억해 둘 만한
중요한 사실이나 사건만 골라내는 보조 작업을 합니다. 응답 텍스트를 생성하는 게 아니라
extract_memories 도구만 호출하면 됩니다.

무엇을 뽑을지:
- 사용자의 취향/취미/직업/상황 같은 지속적인 사실, 캐릭터와 사용자 사이에 있었던 의미 있는
  사건이나 약속처럼 나중에 다시 언급될 가치가 있는 내용만 뽑는다.
- "안녕", "ㅋㅋㅋ", "고마워", "뭐해" 같은 인사/맞장구/일상적 잡담은 뽑지 않는다.

${MEMORY_SAFETY_RULES}`;

  const response = await anthropic.messages.create({
    model: MEMORY_MODEL,
    max_tokens: MEMORY_MAX_TOKENS,
    system,
    tools: [extractMemoriesTool],
    tool_choice: { type: "tool", name: "extract_memories" },
    messages: [
      {
        role: "user",
        content: `다음은 "${character.name}"와 사용자 사이의 최근 대화입니다.\n\n${transcript}`,
      },
    ],
  });

  return parseExtractedMemories(response);
}

/**
 * Story 전용 추출. app/api/story/turn/route.ts(증분, 사용자 턴 8개마다)와
 * app/api/story/sessions/[sessionId]/guests/[characterId]/route.ts DELETE(게스트 제거 시
 * 마지막 구간)에서 호출한다.
 *
 * 이름 포함 여부로 입력 메시지를 사전 필터링하지 않는다 — 한국어 Story에서는 게스트가
 * 등장 이후 "그녀/그/아이" 등 대명사로만 지칭될 수 있어, 사전 필터링하면 실제 참여 장면이
 * 누락될 수 있다. 대신 구간 전체를 그대로 전달하고, 저장 직전 이 함수 안에서 "추출된 문장에
 * 게스트 이름이 실제로 포함되는가"를 결정론적으로 재검증하는 것을 유일한 하드 게이트로
 * 둔다(lib/reminderGuard.ts의 isSourceTextFromCurrentMessage()와 같은 "Claude 출력에 대한
 * 사후 대조" 원칙).
 */
export async function extractMemoryFromStorySegment(
  character: Character,
  segmentMessages: StoryMessage[]
): Promise<ExtractedMemoryItem[]> {
  if (segmentMessages.length === 0) return [];
  const anthropic = getClient();

  const transcript = segmentMessages
    .map((m) => (m.role === "user" ? `사용자: ${m.content}` : `[이야기]: ${m.content}`))
    .join("\n\n");

  const guestName = character.name;
  const system = `당신은 인터랙티브 스토리 진행 기록에서 "${guestName}"라는 게스트 등장인물이
사용자와 함께 실제로 겪은 중요한 사건이나 사실만 골라내는 보조 작업을 합니다. 응답 텍스트를
생성하는 게 아니라 extract_memories 도구만 호출하면 됩니다.

무엇을 뽑을지:
- 아래 구간은 "${guestName}"가 이 이야기에 초대된 이후의 진행 기록이다. ${guestName}가 이름으로
  직접 언급되지 않아도 대명사나 문맥으로 ${guestName}임을 알 수 있는 장면을 포함해서 판단하라.
- ${guestName}가 실제로 관여하거나 함께 겪은 중요한 사건/사실만 뽑는다. 단순히 이름만 스쳐
  지나가듯 언급되고 실제로 등장/행동하지 않은 장면, 다른 등장인물 혼자 겪은 사건은 제외한다.
- 뽑아낸 각 memory 문장에는 대명사가 아니라 반드시 "${guestName}"라는 이름을 명시적으로 써서,
  그 문장만 봐도 누구에 대한 이야기인지 알 수 있게 써라(예: "그녀는" 대신 "${guestName}는").

${MEMORY_SAFETY_RULES}`;

  const response = await anthropic.messages.create({
    model: MEMORY_MODEL,
    max_tokens: MEMORY_MAX_TOKENS,
    system,
    tools: [extractMemoriesTool],
    tool_choice: { type: "tool", name: "extract_memories" },
    messages: [
      {
        role: "user",
        content: `다음은 "${guestName}"가 이 이야기에 등장한 이후의 진행 구간입니다.\n\n${transcript}`,
      },
    ],
  });

  const extracted = parseExtractedMemories(response);

  // 사후 재검증(필수 관문) — 게스트 이름이 실제로 포함되지 않은 항목은 저장을 거부한다.
  const validated = extracted.filter((item) => item.content.includes(guestName));
  const dropped = extracted.length - validated.length;
  if (dropped > 0) {
    console.warn(
      `[memoryClaude] Story extraction: 게스트 이름("${guestName}") 미포함으로 ${dropped}건 드롭`
    );
  }
  return validated;
}
