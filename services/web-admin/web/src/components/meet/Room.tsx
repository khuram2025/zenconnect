import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ConnectionQuality, DisconnectReason, LocalVideoTrack, Room, RoomEvent, Track, VideoPresets,
  type LocalParticipant, type Participant, type RemoteParticipant, type RemoteTrack, type TrackPublication,
} from "livekit-client";
import { toast } from "sonner";
import {
  Ban, Check, ChevronDown, Copy, Crown, Hand, LayoutGrid, Link2, Lock, LockOpen, LogOut, MessageSquare, Mic, MicOff, MonitorUp, MonitorX,
  MoreHorizontal, Pin, PinOff, PhoneOff, Presentation, Settings2, Signal, SmilePlus, Sparkles, UserMinus, UserPlus, Users, Video, VideoOff, Volume2, WifiOff, X,
} from "lucide-react";
import { Avatar } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Dialog } from "@/components/ui/dialog";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { api, errorText, post } from "@/lib/api";
import { inviteText, type Meeting, type MeetingRole } from "@/lib/meetings";
import { BACKGROUNDS, applyEffect, effectsSupported, saveEffect, type Effect } from "./effects";

/**
 * The meeting room: LiveKit room with grid / speaker / presentation layouts, screen share, chat,
 * raise hand, reactions, background effects, a participants panel with host controls, and the lobby.
 *
 * Performance: simulcast (3 layers) + adaptive stream, so each tile receives only the resolution it
 * is drawn at and tiles that are not on screen receive no video; dynacast turns off layers nobody
 * watches at the sender. At most PAGE tiles are drawn; the rest are on the next page.
 */

export interface RoomJoin {
  url: string;
  token: string;
  identity: string;
  role: MeetingRole;
  meeting: Meeting;
}
export interface MediaChoice { mic: boolean; cam: boolean; micId?: string; camId?: string; effect: Effect }
export type LeaveReason = "left" | "ended" | "removed" | "disconnected" | "duplicate";

const PAGE = 16;
const REACTIONS = ["👍", "❤️", "😂", "😮", "👏", "🎉"];
const enc = new TextEncoder();
const dec = new TextDecoder();

interface ChatMsg { id: string; from: string; name: string; text: string; at: number; mine: boolean }
interface Floating { id: number; emoji: string; name: string; left: number }
interface Meta { role?: MeetingRole; user_id?: string | null; guest?: boolean }

const metaOf = (p: Participant): Meta => {
  try {
    return JSON.parse(p.metadata || "{}") as Meta;
  } catch {
    return {};
  }
};
const handOf = (p: Participant) => Number(p.attributes?.hand || 0);
const isHostRole = (r?: MeetingRole) => r === "host" || r === "cohost";

/** Re-renders on room changes, at most once per animation frame. */
function useRoomVersion(room: Room) {
  const [, set] = useState(0);
  useEffect(() => {
    // A timer, not requestAnimationFrame: background tabs get no frames, and a meeting often runs in one.
    let raf: ReturnType<typeof setTimeout> | 0 = 0;
    const bump = () => {
      if (raf) return;
      raf = setTimeout(() => {
        raf = 0;
        set((n) => n + 1);
      }, 30);
    };
    const evs = [
      RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed,
      RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished,
      RoomEvent.ActiveSpeakersChanged, RoomEvent.ConnectionQualityChanged, RoomEvent.ParticipantMetadataChanged,
      RoomEvent.ParticipantAttributesChanged, RoomEvent.TrackPublished, RoomEvent.TrackUnpublished, RoomEvent.ConnectionStateChanged,
      RoomEvent.AudioPlaybackStatusChanged, RoomEvent.ParticipantNameChanged, RoomEvent.ParticipantPermissionsChanged,
    ] as const;
    for (const e of evs) room.on(e, bump);
    return () => {
      for (const e of evs) room.off(e, bump);
      if (raf) clearTimeout(raf);
    };
  }, [room]);
}

function VideoView({ track, mirror, fit = "cover" }: { track: Track; mirror?: boolean; fit?: "cover" | "contain" }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);
  return <video ref={ref} muted playsInline autoPlay className={cn("h-full w-full", fit === "cover" ? "object-cover" : "object-contain", mirror && "-scale-x-100")} />;
}

/** Plays every remote microphone and screen-share sound. */
function AudioRenderer({ room }: { room: Room }) {
  const tracks: RemoteTrack[] = [];
  room.remoteParticipants.forEach((p) =>
    p.audioTrackPublications.forEach((pub) => {
      if (pub.track && pub.isSubscribed) tracks.push(pub.track);
    }));
  return <>{tracks.map((t) => <AudioEl key={t.sid} track={t} />)}</>;
}
function AudioEl({ track }: { track: RemoteTrack }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);
  return <audio ref={ref} autoPlay className="hidden" />;
}

function QualityBars({ q }: { q: ConnectionQuality }) {
  const n = q === ConnectionQuality.Excellent ? 3 : q === ConnectionQuality.Good ? 2 : q === ConnectionQuality.Poor ? 1 : 0;
  const label = q === ConnectionQuality.Lost ? "Connection lost" : q === ConnectionQuality.Poor ? "Poor connection" : q === ConnectionQuality.Good ? "Good connection" : q === ConnectionQuality.Excellent ? "Excellent connection" : "Connection unknown";
  if (q === ConnectionQuality.Unknown) return null;
  return (
    <span className="inline-flex items-end gap-[2px]" title={label} aria-label={label}>
      {[1, 2, 3].map((i) => (
        <span key={i} className={cn("w-[3px] rounded-sm", i <= n ? (n === 1 ? "bg-rose-400" : n === 2 ? "bg-amber-300" : "bg-emerald-400") : "bg-white/30")} style={{ height: 3 + i * 3 }} />
      ))}
    </span>
  );
}

interface TileSpec { key: string; p: Participant; kind: "camera" | "screen" }

function Tile({ t, local, pinned, onPin, compact, big }: { t: TileSpec; local: boolean; pinned: boolean; onPin: () => void; compact?: boolean; big?: boolean }) {
  const { p, kind } = t;
  const pub = p.getTrackPublication(kind === "screen" ? Track.Source.ScreenShare : Track.Source.Camera);
  const track = pub && !pub.isMuted && pub.track ? pub.track : null;
  const micPub = p.getTrackPublication(Track.Source.Microphone);
  const micOn = !!micPub && !micPub.isMuted;
  const meta = metaOf(p);
  const hand = handOf(p);
  const name = p.name || p.identity;
  return (
    <div
      data-testid="meet-tile"
      data-identity={p.identity}
      data-kind={kind}
      data-video={track ? "on" : "off"}
      className={cn(
        "group relative flex h-full w-full items-center justify-center overflow-hidden rounded-xl bg-slate-800 ring-2 transition-[box-shadow]",
        p.isSpeaking && kind === "camera" ? "ring-emerald-400" : "ring-transparent",
      )}
    >
      {track ? (
        <VideoView track={track} mirror={local && kind === "camera"} fit={kind === "screen" || big ? "contain" : "cover"} />
      ) : (
        <div className="flex flex-col items-center gap-2">
          <span className={cn("rounded-full", p.isSpeaking && "ring-4 ring-emerald-400/70")}><Avatar name={name} size={compact ? 44 : 84} /></span>
        </div>
      )}
      {hand > 0 && kind === "camera" && (
        <span className="absolute left-2 top-2 flex items-center gap-1 rounded-full bg-amber-400 px-2 py-0.5 text-[12px] font-semibold text-slate-900 shadow" aria-label={`${name} raised a hand`}>
          <Hand className="h-3.5 w-3.5" />{compact ? "" : "Hand raised"}
        </span>
      )}
      <div className="absolute inset-x-0 bottom-0 flex items-center gap-1.5 bg-gradient-to-t from-black/70 to-transparent px-2.5 pb-1.5 pt-6 text-[12.5px] text-white">
        {kind === "screen" ? <MonitorUp className="h-3.5 w-3.5" /> : !micOn ? <MicOff className="h-3.5 w-3.5 text-rose-300" aria-label="Muted" /> : null}
        <span className="truncate font-medium">{kind === "screen" ? `${name} is presenting` : `${name}${local ? " (you)" : ""}`}</span>
        {kind === "camera" && isHostRole(meta.role) && <span className="rounded bg-white/20 px-1 text-[10.5px]">{meta.role === "host" ? "Host" : "Co-host"}</span>}
        {kind === "camera" && meta.guest && <span className="rounded bg-white/20 px-1 text-[10.5px]">Guest</span>}
        <span className="ml-auto"><QualityBars q={p.connectionQuality} /></span>
      </div>
      <button type="button" onClick={onPin} aria-label={pinned ? `Unpin ${name}` : `Pin ${name}`}
        className="absolute right-2 top-2 rounded-full bg-black/50 p-1.5 text-white opacity-0 transition group-hover:opacity-100 focus:opacity-100">
        {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

function gridCols(n: number) {
  return n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
}

function CtrlButton({ on, label, onClick, children, danger, badge, testid, active }: {
  on?: boolean; label: string; onClick?: () => void; children: ReactNode; danger?: boolean; badge?: number; testid?: string; active?: boolean;
}) {
  return (
    <Tip label={label}>
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        aria-pressed={active}
        data-testid={testid}
        className={cn(
          "relative flex h-11 min-w-11 items-center justify-center rounded-full px-3 text-white transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70",
          danger ? "bg-rose-600 hover:bg-rose-500" : on === false ? "bg-rose-600/90 hover:bg-rose-500" : active ? "bg-sky-500 hover:bg-sky-400" : "bg-white/10 hover:bg-white/20",
        )}
      >
        {children}
        {!!badge && <span className="absolute -right-0.5 -top-0.5 rounded-full bg-sky-500 px-1.5 text-[10.5px] font-semibold">{badge}</span>}
      </button>
    </Tip>
  );
}

export function MeetingRoom({ join, tenantId, media, onLeft }: { join: RoomJoin; tenantId: string | null; media: MediaChoice; onLeft: (r: LeaveReason) => void }) {
  const room = useMemo(
    () =>
      new Room({
        adaptiveStream: true,
        dynacast: true,
        videoCaptureDefaults: { resolution: VideoPresets.h720.resolution },
        publishDefaults: {
          simulcast: true,
          videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
          screenShareEncoding: { maxBitrate: 2_500_000, maxFramerate: 15 },
          dtx: true,
          red: true,
        },
        audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      }),
    [],
  );
  useRoomVersion(room);
  const [meeting, setMeeting] = useState<Meeting>(join.meeting);
  const [state, setState] = useState<"connecting" | "connected" | "reconnecting">("connecting");
  const [panel, setPanel] = useState<null | "chat" | "people">(null);
  const [portrait,setPortrait]=useState(()=>window.matchMedia("(orientation: portrait)").matches);
  useEffect(()=>{
    const media=window.matchMedia("(orientation: portrait)");
    const update=()=>setPortrait(media.matches);
    media.addEventListener("change",update);
    return ()=>media.removeEventListener("change",update);
  },[]);
  const [layout, setLayout] = useState<"auto" | "grid" | "speaker">("auto");
  const [pinned, setPinned] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [chat, setChat] = useState<ChatMsg[]>([]);
  const [unread, setUnread] = useState(0);
  const [floating, setFloating] = useState<Floating[]>([]);
  const [lobby, setLobby] = useState<Array<{ id: string; name: string; guest: boolean }>>([]);
  const [settings, setSettings] = useState(false);
  const [effect, setEffect] = useState<Effect>(media.effect);
  const [started] = useState(Date.now());
  const [, tick] = useState(0);
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const leftRef = useRef(false);

  const local = room.localParticipant;
  const myRole: MeetingRole = (metaOf(local).role as MeetingRole | undefined) ?? join.role;
  const host = isHostRole(myRole) && !!tenantId;
  const base = tenantId ? `/tenants/${tenantId}/meetings/${meeting.id}` : null;

  const hostCall = useCallback(async (path: string, body: unknown = {}) => {
    if (!base) return null;
    try {
      return await post<Record<string, unknown>>(`${base}${path}`, body);
    } catch (e) {
      toast.error(errorText(e));
      return null;
    }
  }, [base]);

  const refreshLobby = useCallback(async () => {
    if (!base || !isHostRole(metaOf(room.localParticipant).role ?? join.role)) return;
    try {
      const r = await api<{ items: Array<{ id: string; name: string; guest: boolean }> }>(`${base}/lobby`);
      setLobby((prev) => {
        const fresh = r.items.filter((x) => !prev.some((p) => p.id === x.id));
        if (fresh.length) {
          toast(`${fresh.map((f) => f.name).join(", ")} ${fresh.length === 1 ? "is" : "are"} waiting in the lobby`, {
            id: "lobby",
            action: { label: "Let in", onClick: () => void Promise.all(fresh.map((f) => post(`${base}/lobby/${f.id}/admit`))).then(refreshLobby) },
          });
        }
        if (!r.items.length) toast.dismiss("lobby");
        return r.items;
      });
    } catch {
      /* not a host any more */
    }
  }, [base, room, join.role]);

  const refreshMeeting = useCallback(async () => {
    if (!base) return;
    try {
      setMeeting(await api<Meeting>(base));
    } catch {
      /* ignore */
    }
  }, [base]);

  // Connect and publish.
  useEffect(() => {
    let cancelled = false;
    const onDisconnected = (reason?: DisconnectReason) => {
      if (leftRef.current) return;
      leftRef.current = true;
      onLeft(reason === DisconnectReason.PARTICIPANT_REMOVED ? "removed" : reason === DisconnectReason.ROOM_DELETED ? "ended"
        : reason === DisconnectReason.DUPLICATE_IDENTITY ? "duplicate" : reason === DisconnectReason.CLIENT_INITIATED ? "left" : "disconnected");
    };
    room.on(RoomEvent.Disconnected, onDisconnected);
    room.on(RoomEvent.Reconnecting, () => setState("reconnecting"));
    room.on(RoomEvent.Reconnected, () => setState("connected"));
    room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(dec.decode(payload)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (topic === "chat" && participant) {
        const m: ChatMsg = { id: String(msg.id ?? Math.random()), from: participant.identity, name: participant.name || participant.identity, text: String(msg.text ?? "").slice(0, 4000), at: Date.now(), mine: false };
        setChat((c) => [...c.slice(-499), m]);
        if (panelRef.current !== "chat") {
          setUnread((n) => n + 1);
          toast(`${m.name}: ${m.text.slice(0, 80)}`, { id: "chat", duration: 3000 });
        }
      } else if (topic === "reaction" && participant) {
        const emoji = String(msg.emoji ?? "");
        if (REACTIONS.includes(emoji)) float(emoji, participant.name || participant.identity);
      } else if (topic === "zc.meeting") {
        // Messages from the console server (host actions).
        switch (msg.type) {
          case "lobby": void refreshLobby(); break;
          case "settings": case "roles": void refreshMeeting(); break;
          case "muted_by_host": toast("A host muted you", { description: "Unmute when you want to speak." }); break;
          case "ask_unmute":
            toast(`${String(msg.by ?? "A host")} asks you to unmute`, { action: { label: "Unmute", onClick: () => void room.localParticipant.setMicrophoneEnabled(true) }, duration: 10_000 });
            break;
          case "declined": toast(`${String(msg.name ?? "Someone")} declined`); break;
          case "removed": toast.error("A host removed you from the meeting"); break;
          case "ended":
            if (!leftRef.current) {
              leftRef.current = true;
              void room.disconnect().then(() => onLeft("ended"));
            }
            break;
        }
      }
    });
    (async () => {
      try {
        await room.connect(join.url, join.token, { autoSubscribe: true });
        if (cancelled) return;
        setState("connected");
        const lp = room.localParticipant;
        await Promise.allSettled([
          media.mic && !meeting.mute_on_entry ? lp.setMicrophoneEnabled(true, media.micId ? { deviceId: media.micId } : undefined) : Promise.resolve(),
          media.cam ? lp.setCameraEnabled(true, media.camId ? { deviceId: media.camId } : undefined) : Promise.resolve(),
        ]);
        if (media.mic && meeting.mute_on_entry) toast("You joined muted", { description: "The organizer mutes everyone on entry." });
        const cam = lp.getTrackPublication(Track.Source.Camera)?.track;
        if (cam instanceof LocalVideoTrack && media.effect !== "none") await applyEffect(cam, media.effect).catch(() => toast.error("Background effects are not available in this browser"));
        void refreshLobby();
      } catch (e) {
        if (cancelled) return;
        toast.error(`Could not connect to the meeting: ${(e as Error).message}`);
        leftRef.current = true;
        onLeft("disconnected");
      }
    })();
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      leftRef.current = true;
      room.removeAllListeners();
      void room.disconnect();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Hosts check the lobby now and then too (in case a signal was missed).
  useEffect(() => {
    if (!host) return;
    const t = setInterval(() => void refreshLobby(), 10_000);
    return () => clearInterval(t);
  }, [host, refreshLobby]);

  function float(emoji: string, name: string) {
    const f = { id: Date.now() + Math.random(), emoji, name, left: 10 + Math.random() * 30 };
    setFloating((x) => [...x.slice(-20), f]);
    setTimeout(() => setFloating((x) => x.filter((y) => y.id !== f.id)), 4000);
  }

  // ---- local controls --------------------------------------------------------------------------------
  const micOn = local.isMicrophoneEnabled;
  const camOn = local.isCameraEnabled;
  const sharing = local.isScreenShareEnabled;
  const myHand = handOf(local) > 0;
  const canShare = (local.permissions?.canPublishSources?.length ?? 0) === 0 || (local.permissions?.canPublishSources ?? []).some((s) => Number(s) === 3 || String(s) === "SCREEN_SHARE");

  const toggleMic = useCallback(() => void local.setMicrophoneEnabled(!local.isMicrophoneEnabled).catch((e) => toast.error(`Microphone: ${(e as Error).message}`)), [local]);
  const toggleCam = useCallback(async () => {
    try {
      await local.setCameraEnabled(!local.isCameraEnabled);
      const cam = local.getTrackPublication(Track.Source.Camera)?.track;
      if (local.isCameraEnabled && cam instanceof LocalVideoTrack && effect !== "none" && !cam.getProcessor()) await applyEffect(cam, effect).catch(() => {});
    } catch (e) {
      toast.error(`Camera: ${(e as Error).message}`);
    }
  }, [local, effect]);
  const toggleShare = async () => {
    try {
      await local.setScreenShareEnabled(!sharing, { audio: true, selfBrowserSurface: "exclude", surfaceSwitching: "include", systemAudio: "include" });
    } catch (e) {
      if ((e as Error).name !== "NotAllowedError") toast.error(`Screen share: ${(e as Error).message}`);
    }
  };
  const toggleHand = () => void local.setAttributes({ hand: myHand ? "" : String(Date.now()) });
  const react = (emoji: string) => {
    void local.publishData(enc.encode(JSON.stringify({ emoji })), { reliable: true, topic: "reaction" });
    float(emoji, "You");
  };
  const sendChat = async (text: string) => {
    const id = crypto.randomUUID();
    await local.publishData(enc.encode(JSON.stringify({ id, text })), { reliable: true, topic: "chat" });
    setChat((c) => [...c.slice(-499), { id, from: local.identity, name: "You", text, at: Date.now(), mine: true }]);
  };
  const leave = () => {
    leftRef.current = true;
    void room.disconnect().then(() => onLeft("left"));
  };
  const endForAll = async () => {
    if (!(await hostCall("/end"))) return;
    leftRef.current = true;
    void room.disconnect().then(() => onLeft("ended"));
  };
  const changeEffect = async (e: Effect) => {
    setEffect(e);
    saveEffect(e);
    const cam = local.getTrackPublication(Track.Source.Camera)?.track;
    if (cam instanceof LocalVideoTrack) await applyEffect(cam, e).catch(() => toast.error("Background effects are not available in this browser"));
  };

  // Keyboard: Ctrl/Cmd+D mic, Ctrl/Cmd+E camera, Ctrl/Cmd+Shift+H hand.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === "d") { e.preventDefault(); toggleMic(); }
      else if (k === "e") { e.preventDefault(); void toggleCam(); }
      else if (k === "h" && e.shiftKey) { e.preventDefault(); toggleHand(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ---- layout ------------------------------------------------------------------------------------------
  const everyone: Participant[] = [local, ...Array.from(room.remoteParticipants.values())];
  const cameraTiles: TileSpec[] = everyone.map((p) => ({ key: `${p.identity}:camera`, p, kind: "camera" as const }));
  const screenTiles: TileSpec[] = everyone.filter((p) => p.isScreenShareEnabled || p.getTrackPublication(Track.Source.ScreenShare)?.track).map((p) => ({ key: `${p.identity}:screen`, p, kind: "screen" as const }));
  const active = room.activeSpeakers.find((p) => p.identity !== local.identity) ?? room.activeSpeakers[0] ?? everyone[1] ?? local;
  const pinnedTile = pinned ? [...screenTiles, ...cameraTiles].find((t) => t.key === pinned) ?? null : null;
  const firstScreen: TileSpec | null = layout !== "grid" ? screenTiles[0] ?? null : null;
  const speaker: TileSpec | null = layout === "speaker" ? cameraTiles.find((t) => t.p === active) ?? null : null;
  const stage: TileSpec | null = pinnedTile ?? firstScreen ?? speaker;
  const gridTiles = stage ? [] : [...(layout === "grid" ? screenTiles : []), ...cameraTiles];
  const pages = Math.max(1, Math.ceil(gridTiles.length / PAGE));
  const pg = Math.min(page, pages - 1);
  const shown = gridTiles.slice(pg * PAGE, pg * PAGE + PAGE);
  const strip = stage ? [...screenTiles, ...cameraTiles].filter((t) => t.key !== stage.key) : [];
  const pinFn = (key: string) => () => setPinned((cur) => (cur === key ? null : key));
  const hands = everyone.filter((p) => handOf(p) > 0).sort((a, b) => handOf(a) - handOf(b));
  const elapsed = Math.floor((Date.now() - started) / 1000);
  const clock = `${Math.floor(elapsed / 3600) ? `${Math.floor(elapsed / 3600)}:` : ""}${String(Math.floor((elapsed % 3600) / 60)).padStart(2, "0")}:${String(elapsed % 60).padStart(2, "0")}`;

  return (
    <div className="flex h-dvh flex-col bg-slate-950 text-white" data-testid="meeting-room" data-state={state}>
      <AudioRenderer room={room} />
      {/* top bar */}
      <header className="flex items-center gap-3 px-4 py-2.5">
        <div className="min-w-0">
          <h1 className="truncate text-[15px] font-semibold" data-testid="meeting-title">{meeting.title}</h1>
          <div className="flex items-center gap-2 text-[12px] text-white/60">
            <span className="tabular-nums">{clock}</span>·<span>{everyone.length} in the meeting</span>
            {meeting.locked && <span className="inline-flex items-center gap-1 text-amber-300"><Lock className="h-3 w-3" />Locked</span>}
          </div>
        </div>
        {state === "reconnecting" && <span className="ml-3 inline-flex items-center gap-1.5 rounded-full bg-amber-500/20 px-3 py-1 text-[12.5px] text-amber-200"><WifiOff className="h-3.5 w-3.5" />Reconnecting…</span>}
        {!room.canPlaybackAudio && (
          <button type="button" onClick={() => void room.startAudio()} className="ml-3 inline-flex items-center gap-1.5 rounded-full bg-sky-500 px-3 py-1 text-[12.5px] font-medium">
            <Volume2 className="h-3.5 w-3.5" />Click to hear the meeting
          </button>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <button type="button" onClick={() => { void navigator.clipboard?.writeText(meeting.join_url); toast.success("Meeting link copied"); }}
            className="hidden items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-[12.5px] hover:bg-white/20 sm:inline-flex" data-testid="copy-link">
            <Link2 className="h-3.5 w-3.5" />{meeting.code_display}
          </button>
          <Menu>
            <MenuTrigger asChild>
              <button type="button" className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-[12.5px] hover:bg-white/20" aria-label="Layout">
                <LayoutGrid className="h-3.5 w-3.5" />{layout === "auto" ? "Auto" : layout === "grid" ? "Grid" : "Speaker"}<ChevronDown className="h-3 w-3" />
              </button>
            </MenuTrigger>
            <MenuContent>
              <MenuLabel>Layout</MenuLabel>
              <MenuItem icon={layout === "auto" ? <Check className="h-4 w-4" /> : <Presentation className="h-4 w-4" />} onSelect={() => setLayout("auto")}>Auto (shared screens large)</MenuItem>
              <MenuItem icon={layout === "grid" ? <Check className="h-4 w-4" /> : <LayoutGrid className="h-4 w-4" />} onSelect={() => setLayout("grid")}>Grid</MenuItem>
              <MenuItem icon={layout === "speaker" ? <Check className="h-4 w-4" /> : <Users className="h-4 w-4" />} onSelect={() => setLayout("speaker")}>Speaker</MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 gap-3 px-3 pb-2">
        {/* stage */}
        <main className="relative flex min-w-0 flex-1 flex-col gap-2">
          {stage ? (
            <>
              <div className="min-h-0 flex-1"><Tile t={stage} local={stage.p === local} pinned={pinned === stage.key} onPin={pinFn(stage.key)} big /></div>
              {strip.length > 0 && (
                <div className="flex h-[118px] shrink-0 gap-2 overflow-x-auto" data-testid="meet-strip">
                  {strip.slice(0, 12).map((t) => (
                    <div key={t.key} className="h-full w-[190px] shrink-0"><Tile t={t} local={t.p === local} pinned={pinned === t.key} onPin={pinFn(t.key)} compact /></div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="flex min-h-0 flex-1 flex-wrap content-center justify-center gap-2" data-testid="meet-grid">
              {shown.map((t) => {
                const cols = portrait ? Math.ceil(shown.length / gridCols(shown.length)) : gridCols(shown.length);
                const rows = Math.ceil(shown.length / cols);
                return (
                  <div key={t.key} style={{ width: `calc(${100 / cols}% - ${((cols - 1) * 8) / cols}px)`, height: `calc(${100 / rows}% - ${((rows - 1) * 8) / rows}px)` }}>
                    <Tile t={t} local={t.p === local} pinned={pinned === t.key} onPin={pinFn(t.key)} compact={shown.length > 9} />
                  </div>
                );
              })}
            </div>
          )}
          {pages > 1 && !stage && (
            <div className="absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full bg-black/60 px-3 py-1 text-[12px]">
              <button type="button" disabled={pg === 0} onClick={() => setPage(pg - 1)} className="disabled:opacity-40">Previous</button>
              <span>{pg + 1} / {pages}</span>
              <button type="button" disabled={pg >= pages - 1} onClick={() => setPage(pg + 1)} className="disabled:opacity-40">Next</button>
            </div>
          )}
          {/* floating reactions */}
          <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-live="polite">
            {floating.map((f) => (
              <div key={f.id} className="absolute bottom-4 animate-float-up text-center" style={{ left: `${f.left}%` }}>
                <div className="text-[40px] leading-none">{f.emoji}</div>
                <div className="mt-1 rounded-full bg-black/60 px-2 text-[11px]">{f.name}</div>
              </div>
            ))}
          </div>
        </main>

        {/* side panel */}
        {panel && (
          <aside className="absolute inset-x-3 bottom-2 top-0 z-10 flex shrink-0 flex-col overflow-hidden rounded-xl bg-white md:static md:w-[340px] text-slate-900 dark:bg-slate-900 dark:text-white" data-testid={`meet-panel-${panel}`}>
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-700">
              <h2 className="text-[14.5px] font-semibold">{panel === "chat" ? "Meeting chat" : `People (${everyone.length})`}</h2>
              <button type="button" onClick={() => setPanel(null)} aria-label="Close panel" className="rounded-md p-1 hover:bg-slate-100 dark:hover:bg-slate-800"><X className="h-4 w-4" /></button>
            </div>
            {panel === "chat" ? (
              <ChatPanel msgs={chat} enabled={meeting.chat_enabled} onSend={sendChat} />
            ) : (
              <PeoplePanel room={room} everyone={everyone} host={host} lobby={lobby} hands={hands} meeting={meeting} hostCall={hostCall} refreshLobby={refreshLobby} base={base} />
            )}
          </aside>
        )}
      </div>

      {/* control bar */}
      <footer className="flex flex-wrap items-center justify-center gap-2 px-3 pb-4 pt-1" data-testid="meet-controls">
        <CtrlButton on={micOn} label={micOn ? "Mute (Ctrl+D)" : "Unmute (Ctrl+D)"} onClick={toggleMic} testid="meet-mic">{micOn ? <Mic className="h-5 w-5" /> : <MicOff className="h-5 w-5" />}</CtrlButton>
        <CtrlButton on={camOn} label={camOn ? "Turn camera off (Ctrl+E)" : "Turn camera on (Ctrl+E)"} onClick={() => void toggleCam()} testid="meet-cam">{camOn ? <Video className="h-5 w-5" /> : <VideoOff className="h-5 w-5" />}</CtrlButton>
        {canShare && (
          <CtrlButton label={sharing ? "Stop sharing" : "Share screen"} active={sharing} onClick={() => void toggleShare()} testid="meet-share">
            {sharing ? <MonitorX className="h-5 w-5" /> : <MonitorUp className="h-5 w-5" />}
          </CtrlButton>
        )}
        <CtrlButton label={myHand ? "Lower hand (Ctrl+Shift+H)" : "Raise hand (Ctrl+Shift+H)"} active={myHand} onClick={toggleHand} testid="meet-hand"><Hand className="h-5 w-5" /></CtrlButton>
        <Menu>
          <MenuTrigger asChild>
            <button type="button" aria-label="React" data-testid="meet-react" className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"><SmilePlus className="h-5 w-5" /></button>
          </MenuTrigger>
          <MenuContent align="center">
            <div className="flex gap-1 p-1">
              {REACTIONS.map((r) => (
                <button key={r} type="button" onClick={() => react(r)} aria-label={`React ${r}`} className="rounded-lg p-1.5 text-[24px] leading-none transition hover:scale-125 hover:bg-muted">{r}</button>
              ))}
            </div>
          </MenuContent>
        </Menu>
        <span className="mx-1 h-8 w-px bg-white/15" />
        <CtrlButton label="Chat" active={panel === "chat"} badge={panel === "chat" ? 0 : unread} onClick={() => { setPanel(panel === "chat" ? null : "chat"); setUnread(0); }} testid="meet-chat"><MessageSquare className="h-5 w-5" /></CtrlButton>
        <CtrlButton label="People" active={panel === "people"} badge={host ? lobby.length || hands.length : hands.length} onClick={() => setPanel(panel === "people" ? null : "people")} testid="meet-people"><Users className="h-5 w-5" /></CtrlButton>
        <Menu>
          <MenuTrigger asChild>
            <button type="button" aria-label="More options" data-testid="meet-more" className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"><MoreHorizontal className="h-5 w-5" /></button>
          </MenuTrigger>
          <MenuContent align="center">
            <MenuItem icon={<Sparkles className="h-4 w-4" />} onSelect={() => setSettings(true)}>Background and devices</MenuItem>
            <MenuItem icon={<Copy className="h-4 w-4" />} onSelect={() => { void navigator.clipboard?.writeText(inviteText(meeting)); toast.success("Invitation copied"); }}>Copy invitation</MenuItem>
            {host && (
              <>
                <MenuSeparator />
                <MenuLabel>Host controls</MenuLabel>
                <MenuItem icon={<MicOff className="h-4 w-4" />} onSelect={() => void hostCall("/mute-all").then((r) => r && toast.success(`Muted ${String(r.muted)} microphone${r.muted === 1 ? "" : "s"}`))}>Mute everyone</MenuItem>
                <MenuItem icon={meeting.locked ? <LockOpen className="h-4 w-4" /> : <Lock className="h-4 w-4" />} onSelect={() => void hostCall("/lock", { locked: !meeting.locked }).then(refreshMeeting)}>
                  {meeting.locked ? "Unlock meeting" : "Lock meeting"}
                </MenuItem>
              </>
            )}
          </MenuContent>
        </Menu>
        <span className="mx-1 h-8 w-px bg-white/15" />
        {host ? (
          <Menu>
            <MenuTrigger asChild>
              <button type="button" data-testid="meet-leave" className="flex h-11 items-center gap-2 rounded-full bg-rose-600 px-4 font-medium text-white hover:bg-rose-500"><PhoneOff className="h-5 w-5" />Leave<ChevronDown className="h-4 w-4" /></button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem icon={<LogOut className="h-4 w-4" />} onSelect={leave}>Leave meeting</MenuItem>
              <MenuItem danger icon={<PhoneOff className="h-4 w-4" />} onSelect={() => void endForAll()}>End meeting for everyone</MenuItem>
            </MenuContent>
          </Menu>
        ) : (
          <button type="button" onClick={leave} data-testid="meet-leave" className="flex h-11 items-center gap-2 rounded-full bg-rose-600 px-4 font-medium text-white hover:bg-rose-500"><PhoneOff className="h-5 w-5" />Leave</button>
        )}
      </footer>
      <DeviceDialog open={settings} onOpenChange={setSettings} room={room} effect={effect} onEffect={(e) => void changeEffect(e)} />
    </div>
  );
}

function ChatPanel({ msgs, enabled, onSend }: { msgs: ChatMsg[]; enabled: boolean; onSend: (t: string) => Promise<void> }) {
  const [text, setText] = useState("");
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [msgs.length]);
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setText("");
    try {
      await onSend(t);
    } catch (e) {
      toast.error(`Message not sent: ${(e as Error).message}`);
    }
  };
  return (
    <>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3" data-testid="meet-chat-list">
        {msgs.length === 0 && <p className="text-[12.5px] text-slate-500">Messages are seen by everyone in the meeting right now, and are not kept after it ends.</p>}
        {msgs.map((m) => (
          <div key={m.id} className={cn("flex flex-col", m.mine && "items-end")}>
            <div className="text-[11.5px] text-slate-500">{m.name} · {new Date(m.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</div>
            <div className={cn("mt-0.5 max-w-[260px] whitespace-pre-wrap break-words rounded-2xl px-3 py-1.5 text-[13.5px]", m.mine ? "bg-sky-600 text-white" : "bg-slate-100 dark:bg-slate-800")}>{m.text}</div>
          </div>
        ))}
        <div ref={end} />
      </div>
      <form className="flex gap-2 border-t border-slate-200 p-3 dark:border-slate-700" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
          disabled={!enabled}
          rows={1}
          maxLength={4000}
          placeholder={enabled ? "Send a message to everyone" : "The organizer turned chat off"}
          aria-label="Message"
          data-testid="meet-chat-input"
          className="min-h-[38px] flex-1 resize-none rounded-lg border border-slate-300 bg-transparent px-3 py-2 text-[13.5px] focus:outline-none focus:ring-2 focus:ring-sky-500 dark:border-slate-600"
        />
        <Button type="submit" size="sm" disabled={!enabled || !text.trim()} className="h-[38px]">Send</Button>
      </form>
    </>
  );
}

function PeoplePanel({ room, everyone, host, lobby, hands, meeting, hostCall, refreshLobby, base }: {
  room: Room; everyone: Participant[]; host: boolean; lobby: Array<{ id: string; name: string; guest: boolean }>; hands: Participant[]; meeting: Meeting;
  hostCall: (path: string, body?: unknown) => Promise<Record<string, unknown> | null>; refreshLobby: () => Promise<void>; base: string | null;
}) {
  const [q, setQ] = useState("");
  const [invite, setInvite] = useState(false);
  const order = [...everyone].sort((a, b) => (handOf(b) > 0 ? 1 : 0) - (handOf(a) > 0 ? 1 : 0) || (isHostRole(metaOf(b).role) ? 1 : 0) - (isHostRole(metaOf(a).role) ? 1 : 0) || (a.name ?? "").localeCompare(b.name ?? ""));
  const shown = order.filter((p) => !q || (p.name ?? p.identity).toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="flex gap-2 px-4 pt-3">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people" aria-label="Search people"
          className="h-9 flex-1 rounded-lg border border-slate-300 bg-transparent px-3 text-[13px] focus:outline-none focus:ring-2 focus:ring-sky-500 dark:border-slate-600" />
        {base && <Button size="sm" variant="secondary" onClick={() => setInvite(true)}><UserPlus className="h-4 w-4" />Add</Button>}
      </div>
      {host && lobby.length > 0 && (
        <section className="mx-3 mt-3 rounded-xl border border-amber-300 bg-amber-50 p-3 dark:border-amber-500/40 dark:bg-amber-500/10" data-testid="meet-lobby">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-[12.5px] font-semibold">Waiting in the lobby ({lobby.length})</h3>
            {lobby.length > 1 && <button type="button" className="text-[12px] font-medium text-sky-700 hover:underline dark:text-sky-300" onClick={() => void hostCall("/lobby/admit-all").then(refreshLobby)}>Let everyone in</button>}
          </div>
          <ul className="space-y-1.5">
            {lobby.map((l) => (
              <li key={l.id} className="flex items-center gap-2 text-[13px]">
                <Avatar name={l.name} size={26} />
                <span className="min-w-0 flex-1 truncate">{l.name}{l.guest && <span className="ml-1 text-[11px] text-slate-500">(guest)</span>}</span>
                <button type="button" onClick={() => void hostCall(`/lobby/${l.id}/admit`).then(refreshLobby)} className="rounded-full bg-emerald-600 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-emerald-500" data-testid="lobby-admit">Admit</button>
                <button type="button" onClick={() => void hostCall(`/lobby/${l.id}/deny`).then(refreshLobby)} aria-label={`Deny ${l.name}`} className="rounded-full p-1 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-700"><Ban className="h-4 w-4" /></button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {hands.length > 0 && <p className="px-4 pt-3 text-[12px] text-amber-700 dark:text-amber-300">{hands.length} raised {hands.length === 1 ? "hand" : "hands"}, in order</p>}
      <ul className="px-2 py-2" data-testid="meet-people-list">
        {shown.map((p) => {
          const meta = metaOf(p);
          const mine = p === room.localParticipant;
          const mic = p.getTrackPublication(Track.Source.Microphone);
          const micOn = !!mic && !mic.isMuted;
          const camOn = p.isCameraEnabled;
          return (
            <li key={p.identity} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-slate-100 dark:hover:bg-slate-800" data-testid="meet-person">
              <span className={cn("rounded-full", p.isSpeaking && "ring-2 ring-emerald-500")}><Avatar name={p.name || p.identity} size={30} /></span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px] font-medium">{p.name || p.identity}{mine && " (you)"}</span>
                <span className="block text-[11.5px] text-slate-500">{meta.role === "host" ? "Organizer" : meta.role === "cohost" ? "Co-host" : meta.guest ? "Guest" : "Attendee"}</span>
              </span>
              {handOf(p) > 0 && <Hand className="h-4 w-4 text-amber-500" aria-label="Hand raised" />}
              {camOn ? <Video className="h-4 w-4 text-slate-400" aria-label="Camera on" /> : <VideoOff className="h-4 w-4 text-slate-400" aria-label="Camera off" />}
              {micOn ? <Mic className="h-4 w-4 text-slate-400" aria-label="Unmuted" /> : <MicOff className="h-4 w-4 text-rose-500" aria-label="Muted" />}
              {host && !mine && (
                <Menu>
                  <MenuTrigger asChild>
                    <button type="button" aria-label={`Options for ${p.name}`} className="rounded-full p-1 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-700"><MoreHorizontal className="h-4 w-4" /></button>
                  </MenuTrigger>
                  <MenuContent>
                    {micOn
                      ? <MenuItem icon={<MicOff className="h-4 w-4" />} onSelect={() => void hostCall(`/participants/${encodeURIComponent(p.identity)}/mute`, { kind: "audio" })}>Mute</MenuItem>
                      : <MenuItem icon={<Mic className="h-4 w-4" />} onSelect={() => void hostCall(`/participants/${encodeURIComponent(p.identity)}/ask-unmute`).then((r) => r && toast.success(`Asked ${p.name} to unmute`))}>Ask to unmute</MenuItem>}
                    {camOn && <MenuItem icon={<VideoOff className="h-4 w-4" />} onSelect={() => void hostCall(`/participants/${encodeURIComponent(p.identity)}/mute`, { kind: "video" })}>Turn camera off</MenuItem>}
                    {p.isScreenShareEnabled && <MenuItem icon={<MonitorX className="h-4 w-4" />} onSelect={() => void hostCall(`/participants/${encodeURIComponent(p.identity)}/mute`, { kind: "screen" })}>Stop their screen share</MenuItem>}
                    {handOf(p) > 0 && <MenuItem icon={<Hand className="h-4 w-4" />} onSelect={() => void hostCall(`/participants/${encodeURIComponent(p.identity)}/lower-hand`)}>Lower hand</MenuItem>}
                    {!meta.guest && meta.role !== "host" && (
                      <MenuItem icon={<Crown className="h-4 w-4" />} onSelect={() => void hostCall(`/participants/${encodeURIComponent(p.identity)}/role`, { role: meta.role === "cohost" ? "attendee" : "cohost" })}>
                        {meta.role === "cohost" ? "Make attendee" : "Make co-host"}
                      </MenuItem>
                    )}
                    <MenuSeparator />
                    <MenuItem danger icon={<UserMinus className="h-4 w-4" />} onSelect={() => void hostCall(`/participants/${encodeURIComponent(p.identity)}/remove`)}>Remove from meeting</MenuItem>
                  </MenuContent>
                </Menu>
              )}
            </li>
          );
        })}
      </ul>
      {base && <InviteDialog open={invite} onOpenChange={setInvite} base={base} meeting={meeting} />}
    </div>
  );
}

/** Ring colleagues into the meeting, or copy the link for anyone else. */
function InviteDialog({ open, onOpenChange, base, meeting }: { open: boolean; onOpenChange: (v: boolean) => void; base: string; meeting: Meeting }) {
  const tid = base.split("/")[2]!;
  const [q, setQ] = useState("");
  const [people, setPeople] = useState<Array<{ user_id: string | null; name: string; extension: string; is_me: boolean }>>([]);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      void api<{ items: Array<{ user_id: string | null; name: string; extension: string; is_me: boolean }> }>(`/tenants/${tid}/directory?q=${encodeURIComponent(q)}&limit=30`)
        .then((r) => setPeople(r.items.filter((x) => x.user_id && !x.is_me)))
        .catch(() => setPeople([]));
    }, 200);
    return () => clearTimeout(t);
  }, [open, q, tid]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Add people" description="Colleagues get a ringing invitation in ZenConnect. Anyone else can join with the link.">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search colleagues" aria-label="Search colleagues" autoFocus
        className="h-9 w-full rounded-lg border border-border bg-transparent px-3 text-[13px] focus:outline-none focus:ring-2 focus:ring-ring" />
      <ul className="mt-2 max-h-72 space-y-0.5 overflow-y-auto">
        {people.map((p) => (
          <li key={p.user_id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted">
            <Avatar name={p.name} size={28} />
            <span className="min-w-0 flex-1 truncate text-[13px]">{p.name} <span className="font-mono text-[11.5px] text-muted-fg">{p.extension}</span></span>
            <Button size="sm" variant="secondary" onClick={() => void post(`${base}/ring`, { user_ids: [p.user_id] }).then(() => toast.success(`Ringing ${p.name}`)).catch((e) => toast.error(errorText(e)))}>
              <Signal className="h-3.5 w-3.5" />Ring
            </Button>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex items-center gap-2 rounded-lg bg-muted p-2 text-[12.5px]">
        <span className="min-w-0 flex-1 truncate font-mono">{meeting.join_url}</span>
        <Button size="sm" variant="ghost" onClick={() => { void navigator.clipboard?.writeText(meeting.join_url); toast.success("Link copied"); }}><Copy className="h-3.5 w-3.5" />Copy</Button>
      </div>
    </Dialog>
  );
}

function DeviceDialog({ open, onOpenChange, room, effect, onEffect }: { open: boolean; onOpenChange: (v: boolean) => void; room: Room; effect: Effect; onEffect: (e: Effect) => void }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [fx, setFx] = useState(false);
  useEffect(() => {
    if (!open) return;
    void navigator.mediaDevices?.enumerateDevices().then(setDevices).catch(() => setDevices([]));
    void effectsSupported().then(setFx);
  }, [open]);
  const pick = (kind: MediaDeviceKind) => devices.filter((d) => d.kind === kind && d.deviceId);
  const active = (kind: MediaDeviceKind) => room.getActiveDevice(kind) ?? "";
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Background and devices" wide>
      <div className="space-y-4">
        {(["audioinput", "videoinput", "audiooutput"] as MediaDeviceKind[]).map((k) => (
          <label key={k} className="block text-[13px]">
            <span className="mb-1 block font-medium">{k === "audioinput" ? "Microphone" : k === "videoinput" ? "Camera" : "Speaker"}</span>
            <select value={active(k)} onChange={(e) => void room.switchActiveDevice(k, e.target.value).catch((err) => toast.error((err as Error).message))}
              className="h-9 w-full rounded-lg border border-border bg-card px-2 text-[13px]" disabled={!pick(k).length}>
              {pick(k).length ? pick(k).map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label || d.deviceId}</option>) : <option>Not available in this browser</option>}
            </select>
          </label>
        ))}
        <div>
          <span className="mb-1.5 block text-[13px] font-medium">Background</span>
          {!fx ? <p className="text-[12.5px] text-muted-fg">This browser can't apply background effects.</p> : <EffectPicker effect={effect} onEffect={onEffect} />}
        </div>
      </div>
    </Dialog>
  );
}

export function EffectPicker({ effect, onEffect }: { effect: Effect; onEffect: (e: Effect) => void }) {
  const opt = (e: Effect, label: string, child: ReactNode) => (
    <button key={e} type="button" onClick={() => onEffect(e)} aria-pressed={effect === e} aria-label={label} title={label}
      className={cn("flex h-16 w-24 items-center justify-center overflow-hidden rounded-lg border-2 bg-muted text-[12px] font-medium", effect === e ? "border-primary" : "border-transparent hover:border-border")}>
      {child}
    </button>
  );
  return (
    <div className="flex flex-wrap gap-2" data-testid="effect-picker">
      {opt("none", "No effect", <span>None</span>)}
      {opt("blur-light", "Slight blur", <span className="blur-[1px]">Slight blur</span>)}
      {opt("blur", "Blur", <span className="blur-[2px]">Blur</span>)}
      {BACKGROUNDS.map((b) => opt(`image:${b.src}`, b.label, <img src={b.src} alt="" className="h-full w-full object-cover" />))}
    </div>
  );
}

export type { LocalParticipant, RemoteParticipant, TrackPublication };
