import { NextRequest, NextResponse } from "next/server";
import { getCharacterById } from "@/lib/characters";
import { getMemoriesForCharacter } from "@/lib/memoryStore";
import { MemoryListItem, MemoryListResponse } from "@/types";

// GET /api/memories?characterId=xxx -> 해당 캐릭터의 활성 Shared Memory 전체 목록
// (MemoryPanel용, read-only). selectMemoriesForPrompt()(Claude prompt용 top-5)와는
// 별개로, getMemoriesForCharacter()가 반환하는 전체 활성 memory를 그대로 내려준다.
export async function GET(req: NextRequest) {
  const characterId = new URL(req.url).searchParams.get("characterId");
  if (!characterId) {
    return NextResponse.json({ error: "characterId는 필수입니다." }, { status: 400 });
  }

  const character = getCharacterById(characterId);
  if (!character) {
    return NextResponse.json({ error: "존재하지 않는 캐릭터입니다." }, { status: 404 });
  }

  try {
    // 정렬: 중요도 내림차순, 동점이면 최근 갱신(updatedAt) 내림차순. Claude prompt용
    // rankMemories()의 내부 스코어링 공식과는 다른, UI 전용 정렬이라 여기서 직접 한다.
    const memories: MemoryListItem[] = getMemoriesForCharacter(characterId)
      .map((m) => ({
        id: m.id,
        content: m.content,
        importance: m.importance,
        source: { type: m.source.type },
        updatedAt: m.updatedAt,
      }))
      .sort((a, b) =>
        b.importance !== a.importance
          ? b.importance - a.importance
          : b.updatedAt.localeCompare(a.updatedAt)
      );

    const body: MemoryListResponse = { memories };
    return NextResponse.json(body);
  } catch (err) {
    console.error("[api/memories] 조회 실패:", err);
    return NextResponse.json({ error: "기억 목록을 불러오지 못했습니다." }, { status: 500 });
  }
}
