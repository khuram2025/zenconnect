import { useCallback } from "react";
import { toast } from "sonner";
import { usePhone } from "@/lib/phone";
import { useMeetNow } from "@/lib/meetings";
import { collab, otherMember, useCollab, type Conversation, type Person } from "@/lib/collab";
import { errorText } from "@/lib/api";

/** Ring everyone in a group chat up to this size; bigger groups and channels get a card to join from. */
const RING_UP_TO = 10;

/**
 * Calls and meetings from a chat or channel, through the existing phone and meetings:
 *   - audio: the browser phone dials the colleague's extension (direct chats);
 *   - video and "Meet now": an instant meeting in the workspace that rings the people of a direct or small
 *     group chat, and a "Join" card posted to the conversation so anyone in it can join later.
 */
export function useConversationCalls(conv: Conversation, people: Map<string, Person>, title: string) {
  const c = useCollab()!;
  const { phone } = usePhone();
  const meetNow = useMeetNow(c.tid);
  const other = otherMember(conv, c.myId);
  const ext = other ? people.get(other)?.extension ?? null : null;

  const dial = useCallback((number: string) => {
    try {
      if (!phone) throw new Error("The browser phone is not available here");
      phone.dial(number);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not place the call");
    }
  }, [phone]);

  const meet = useCallback(async (kind: "video" | "meet") => {
    const others = conv.members.map((m) => m.user_id).filter((u) => u !== c.myId);
    const ring = conv.kind === "direct" || (conv.kind === "group" && others.length <= RING_UP_TO);
    const meetingTitle = kind === "video" && conv.kind === "direct" ? `Video call with ${title}` : conv.kind === "channel" ? `${title} meeting` : `Meeting in ${title}`;
    const m = await meetNow({ userIds: ring ? others : [], title: meetingTitle.slice(0, 120) });
    if (!m) return;
    try {
      await collab(c.tid, `conversations/${conv.id}/messages`, {
        method: "POST",
        body: { kind: "meeting", meta: { code: m.code, title: meetingTitle.slice(0, 120) }, client_id: `meet-${m.code}` },
      });
    } catch (e) {
      toast.error(`The meeting started, but its card couldn't be posted: ${errorText(e)}`);
    }
  }, [c.myId, c.tid, conv.id, conv.kind, conv.members, meetNow, title]);

  return {
    /** Call the colleague's extension (direct chats with someone who has one). */
    audio: ext ? () => dial(ext) : null,
    audioLabel: ext ? `Call ${ext}` : null,
    video: conv.kind === "direct" ? () => {
      if (phone?.call) return toast.message("Finish the current call before starting another.");
      if (!ext || !phone?.enabled || phone.status!=="ready") return void meet("video");
      try { phone.dial(ext,title,{video:true}); } catch(e) { toast.error(errorText(e)); }
    } : null,
    meet: conv.kind !== "direct" && (conv.kind !== "announcement" || conv.me.role === "owner") ? () => void meet("meet") : null,
    dial,
  };
}
