import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { createLocalAudioTrack, createLocalVideoTrack, LocalVideoTrack, type LocalAudioTrack } from "livekit-client";
import { toast } from "sonner";
import { CalendarClock, Hourglass, Loader2, Lock, Mic, MicOff, PhoneOff, RotateCcw, Sparkles, Video, VideoOff } from "lucide-react";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog } from "@/components/ui/dialog";
import { ApiError, api, errorText, post } from "@/lib/api";
import { useMe } from "@/lib/session";
import type { JoinResult, PublicMeeting } from "@/lib/meetings";
import { MeetingRoom, EffectPicker, type LeaveReason, type MediaChoice, type RoomJoin } from "@/components/meet/Room";
import { applyEffect, effectsSupported, savedEffect, saveEffect, type Effect } from "@/components/meet/effects";

/**
 * /m/<code>: one page for everyone. Colleagues who are signed in join as themselves; anyone else joins
 * as a guest with their name (and the passcode, if the meeting has one) and waits in the lobby when the
 * meeting's rule says so. Before joining, people see themselves, pick devices and a background.
 */
type Stage =
  | { s: "prejoin" }
  | { s: "joining" }
  | { s: "waiting"; ticket: string }
  | { s: "in"; join: RoomJoin; media: MediaChoice }
  | { s: "left"; reason: LeaveReason | "denied" | "ended_lobby" };

const NAME_KEY = "zc.meet.name";
const PREF_KEY = "zc.meet.media";

function savedMedia(): { mic: boolean; cam: boolean; micId?: string; camId?: string } {
  try {
    return { mic: true, cam: true, ...(JSON.parse(localStorage.getItem(PREF_KEY) ?? "{}") as object) };
  } catch {
    return { mic: true, cam: true };
  }
}

export function MeetingPage({roomCode,onClose}:{roomCode?:string;onClose?:()=>void}={}) {
  const params = useParams();
  const code = roomCode ?? params.code ?? "";
  const { data: me } = useMe();
  const info = useQuery({ queryKey: ["meet-public", code], queryFn: () => api<PublicMeeting>(`/public/meet/${code}`), retry: false });
  const [stage, setStage] = useState<Stage>({ s: "prejoin" });
  const [name, setName] = useState(() => localStorage.getItem(NAME_KEY) ?? "");
  const [passcode, setPasscode] = useState("");
  const [fieldErr, setFieldErr] = useState<string | null>(null);
  const [media, setMedia] = useState(savedMedia);
  const [effect, setEffect] = useState<Effect>(savedEffect);
  const [fxOpen, setFxOpen] = useState(false);
  const preview = usePreview(stage.s === "prejoin" || stage.s === "joining" || stage.s === "waiting", media, effect);
  const m = info.data;
  const member = m?.member ?? null;
  const lobbyAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    const oldTitle=document.title;
    document.title = m ? `${m.title} · ZenConnect` : "Meeting · ZenConnect";
    return ()=>{document.title=oldTitle;};
  }, [m]);
  useEffect(() => {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(media));
    } catch {
      /* ignore */
    }
  }, [media]);
  // Leaving the lobby page tells the host not to wait for us.
  useEffect(() => () => lobbyAbort.current?.abort(), []);

  const choice = (): MediaChoice => ({ mic: media.mic, cam: media.cam, micId: preview.micId ?? media.micId, camId: preview.camId ?? media.camId, effect });

  const enter = (r: JoinResult) => {
    if (r.status === "admitted") {
      preview.stop();
      setStage({ s: "in", join: { url: r.url, token: r.token, identity: r.identity, role: r.role, meeting: r.meeting }, media: choice() });
    } else if (r.status === "waiting") {
      setStage({ s: "waiting", ticket: r.ticket });
      void waitInLobby(r.ticket);
    } else if (r.status === "denied") setStage({ s: "left", reason: "denied" });
    else setStage({ s: "left", reason: "ended_lobby" });
  };

  async function waitInLobby(ticket: string) {
    const ac = new AbortController();
    lobbyAbort.current = ac;
    for (;;) {
      if (ac.signal.aborted) return;
      try {
        const res = await fetch(`/api/v1/public/meet/${code}/lobby?ticket=${encodeURIComponent(ticket)}&wait=25`, { signal: ac.signal, credentials: "same-origin" });
        const r = (await res.json()) as JoinResult;
        if (!res.ok) throw new Error((r as unknown as { detail?: string }).detail ?? "Lobby error");
        if (r.status !== "waiting") return enter(r);
      } catch (e) {
        if (ac.signal.aborted) return;
        await new Promise((res) => setTimeout(res, 3000));
        if ((e as Error).message === "Lobby ticket not found") return setStage({ s: "left", reason: "denied" });
      }
    }
  }

  const leaveLobby = (ticket: string) => {
    lobbyAbort.current?.abort();
    void fetch(`/api/v1/public/meet/${code}/lobby?ticket=${encodeURIComponent(ticket)}`, { method: "DELETE", headers: { "X-Requested-With": "zenconnect" } });
    setStage({ s: "left", reason: "left" });
  };

  const join = async () => {
    if (!m) return;
    setFieldErr(null);
    if (!member && !name.trim()) {
      setFieldErr("Enter your name so people know who you are");
      return;
    }
    setStage({ s: "joining" });
    try {
      let r: JoinResult;
      if (member) r = await post<JoinResult>(`/tenants/${member.tenant_id}/meetings/${member.meeting_id}/join`, {});
      else {
        localStorage.setItem(NAME_KEY, name.trim());
        r = await post<JoinResult>(`/public/meet/${code}/join`, { name: name.trim(), ...(m.needs_passcode ? { passcode } : {}) });
      }
      enter(r);
    } catch (e) {
      setStage({ s: "prejoin" });
      if (e instanceof ApiError && e.fieldError("passcode")) setFieldErr("That passcode is not right");
      else toast.error(errorText(e));
    }
  };

  if (stage.s === "in") {
    return (
      <MeetingRoom
        join={stage.join}
        tenantId={member?.tenant_id ?? null}
        media={stage.media}
        onLeft={(reason) => onClose && reason==="left" ? onClose() : setStage({ s: "left", reason })}
      />
    );
  }

  return (
    <div className="min-h-dvh bg-gradient-to-br from-slate-950 via-slate-900 to-slate-800 text-white">
      <header className="flex items-center gap-3 px-6 py-4">
        <Logo light className="h-7" />
        {onClose ? <button type="button" className="ml-auto rounded-lg bg-white/10 px-4 py-2 text-sm font-medium hover:bg-white/20" data-testid="close-meeting" onClick={()=>{
          if(stage.s==="waiting")leaveLobby(stage.ticket);
          onClose();
        }}>Back to workspace</button> : me && member?.tenant_slug && <Link to={`/${member.tenant_slug}/meet`} className="ml-auto text-[13px] text-white/70 hover:text-white">My meetings</Link>}
      </header>
      <div className="mx-auto flex max-w-5xl flex-col items-center gap-8 px-6 pb-12 pt-6 lg:flex-row lg:items-start">
        {/* preview */}
        <div className="w-full max-w-[620px]">
          <div className="relative aspect-video overflow-hidden rounded-2xl bg-slate-800 shadow-2xl" data-testid="meet-preview">
            {preview.video && media.cam ? <PreviewVideo track={preview.video} /> : (
              <div className="flex h-full items-center justify-center text-white/60">{preview.camError ?? "Your camera is off"}</div>
            )}
            {preview.level > 0.02 && media.mic && (
              <div className="absolute left-3 top-3 flex items-end gap-[3px]" aria-hidden>
                {[0.1, 0.25, 0.45].map((t, i) => <span key={i} className={preview.level > t ? "w-1 rounded bg-emerald-400" : "w-1 rounded bg-white/30"} style={{ height: 6 + i * 5 }} />)}
              </div>
            )}
            <div className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-2 bg-gradient-to-t from-black/60 to-transparent p-3">
              <RoundToggle on={media.mic} onClick={() => setMedia({ ...media, mic: !media.mic })} label={media.mic ? "Turn microphone off" : "Turn microphone on"} testid="pre-mic">
                {media.mic ? <Mic className="h-5 w-5" /> : <MicOff className="h-5 w-5" />}
              </RoundToggle>
              <RoundToggle on={media.cam} onClick={() => setMedia({ ...media, cam: !media.cam })} label={media.cam ? "Turn camera off" : "Turn camera on"} testid="pre-cam">
                {media.cam ? <Video className="h-5 w-5" /> : <VideoOff className="h-5 w-5" />}
              </RoundToggle>
              <button type="button" onClick={() => setFxOpen(true)} aria-label="Background effects" className="flex h-11 w-11 items-center justify-center rounded-full bg-white/15 hover:bg-white/25"><Sparkles className="h-5 w-5" /></button>
            </div>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <DevicePick kind="audioinput" value={preview.micId} onChange={(id) => setMedia({ ...media, micId: id })} devices={preview.devices} />
            <DevicePick kind="videoinput" value={preview.camId} onChange={(id) => setMedia({ ...media, camId: id })} devices={preview.devices} />
          </div>
        </div>

        {/* join card */}
        <div className="w-full max-w-sm">
          {info.isPending ? (
            <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin" /></div>
          ) : info.isError || !m ? (
            <div className="rounded-2xl bg-white/5 p-6">
              <h1 className="text-[20px] font-semibold">Meeting not found</h1>
              <p className="mt-2 text-[14px] text-white/70">Check the link or the meeting code. The meeting may have been cancelled.</p>
            </div>
          ) : stage.s === "left" ? (
            <LeftCard reason={stage.reason} onRejoin={() => setStage({ s: "prejoin" })} member={!onClose && !!member} slug={member?.tenant_slug ?? null} />
          ) : (
            <div className="rounded-2xl bg-white/5 p-6 backdrop-blur" data-testid="meet-join-card">
              {m.company && <div className="text-[12.5px] uppercase tracking-wide text-white/50">{m.company}</div>}
              <h1 className="mt-1 text-[22px] font-semibold leading-tight" data-testid="meet-join-title">{m.title}</h1>
              <div className="mt-2 space-y-1 text-[13.5px] text-white/70">
                {m.organizer_name && <div>Organised by {m.organizer_name}</div>}
                {m.starts_at && m.status !== "live" && <div className="inline-flex items-center gap-1.5"><CalendarClock className="h-4 w-4" />{new Date(m.starts_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</div>}
                {m.status === "live" && <div className="inline-flex items-center gap-1.5 text-emerald-300"><span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />In progress</div>}
                <div className="font-mono text-[12.5px] text-white/50">{m.code_display}</div>
              </div>
              {!m.installed ? (
                <p className="mt-5 rounded-lg bg-amber-500/15 p-3 text-[13px] text-amber-200">Meetings are not set up on this system yet.</p>
              ) : stage.s === "waiting" ? (
                <div className="mt-6 text-center" data-testid="meet-lobby-wait">
                  <Hourglass className="mx-auto h-8 w-8 animate-pulse text-sky-300" />
                  <p className="mt-3 text-[15px] font-medium">Someone in the meeting will let you in soon</p>
                  <p className="mt-1 text-[13px] text-white/60">We let the hosts know you're waiting. Keep this page open.</p>
                  <Button variant="secondary" className="mt-5" onClick={() => leaveLobby(stage.ticket)}><PhoneOff className="h-4 w-4" />Leave</Button>
                </div>
              ) : !member && me && !m.allow_guests ? (
                <p className="mt-5 text-[13.5px] text-white/70">This meeting is for people in the company that organised it.</p>
              ) : (
                <form className="mt-6 space-y-3" onSubmit={(e) => { e.preventDefault(); void join(); }}>
                  {member ? (
                    <p className="text-[13.5px] text-white/80">Joining as <span className="font-semibold text-white">{me?.user.display_name}</span></p>
                  ) : !m.allow_guests ? (
                    <p className="text-[13.5px] text-white/80">This meeting is for people in the company only. <Link className="text-sky-300 underline" to={`/login?next=${encodeURIComponent(`/m/${code}`)}`}>Sign in</Link> to join.</p>
                  ) : (
                    <>
                      <label className="block text-[13px]">
                        <span className="mb-1 block text-white/70">Your name</span>
                        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoFocus placeholder="Name shown to others" data-testid="guest-name"
                          className="border-white/20 bg-white/10 text-white placeholder:text-white/40" />
                      </label>
                      {m.needs_passcode && (
                        <label className="block text-[13px]">
                          <span className="mb-1 block text-white/70">Passcode</span>
                          <Input value={passcode} onChange={(e) => setPasscode(e.target.value.replace(/\D/g, ""))} inputMode="numeric" maxLength={10} data-testid="guest-passcode"
                            className="border-white/20 bg-white/10 font-mono text-white" />
                        </label>
                      )}
                      {!me && <p className="text-[12px] text-white/50">Have an account? <Link className="text-sky-300 underline" to={`/login?next=${encodeURIComponent(`/m/${code}`)}`}>Sign in</Link></p>}
                    </>
                  )}
                  {fieldErr && <p className="text-[13px] text-rose-300" role="alert">{fieldErr}</p>}
                  {m.locked && <p className="inline-flex items-center gap-1.5 text-[13px] text-amber-300"><Lock className="h-4 w-4" />The meeting is locked</p>}
                  {(member || m.allow_guests) && (
                    <Button type="submit" size="lg" className="w-full" loading={stage.s === "joining"} data-testid="meet-join">Join now</Button>
                  )}
                </form>
              )}
            </div>
          )}
        </div>
      </div>
      <Dialog open={fxOpen} onOpenChange={setFxOpen} title="Background" wide>
        <EffectsBody effect={effect} onEffect={(e) => { setEffect(e); saveEffect(e); }} />
      </Dialog>
    </div>
  );
}

function EffectsBody({ effect, onEffect }: { effect: Effect; onEffect: (e: Effect) => void }) {
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => {
    void effectsSupported().then(setOk);
  }, []);
  if (ok === null) return <Loader2 className="h-5 w-5 animate-spin" />;
  if (!ok) return <p className="text-[13px] text-muted-fg">This browser can't apply background effects.</p>;
  return <EffectPicker effect={effect} onEffect={onEffect} />;
}

function LeftCard({ reason, onRejoin, member, slug }: { reason: LeaveReason | "denied" | "ended_lobby"; onRejoin: () => void; member: boolean; slug: string | null }) {
  const text = {
    left: ["You left the meeting", null],
    ended: ["The meeting has ended", "The host ended the meeting for everyone."],
    removed: ["You were removed from the meeting", "A host removed you."],
    disconnected: ["You lost the connection", "Check your network and join again."],
    duplicate: ["You joined from another window", "This window left the meeting."],
    denied: ["You were not let in", "Someone in the meeting declined your request."],
    ended_lobby: ["The meeting is over", null],
  }[reason];
  return (
    <div className="rounded-2xl bg-white/5 p-6" data-testid="meet-left">
      <h1 className="text-[20px] font-semibold">{text[0]}</h1>
      {text[1] && <p className="mt-2 text-[14px] text-white/70">{text[1]}</p>}
      <div className="mt-5 flex gap-2">
        {reason !== "removed" && reason !== "denied" && reason !== "ended" && <Button onClick={onRejoin}><RotateCcw className="h-4 w-4" />Rejoin</Button>}
        {member && slug && <Link to={`/${slug}/meet`}><Button variant="secondary">My meetings</Button></Link>}
      </div>
    </div>
  );
}

function RoundToggle({ on, onClick, label, children, testid }: { on: boolean; onClick: () => void; label: string; children: React.ReactNode; testid: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} aria-pressed={on} data-testid={testid}
      className={on ? "flex h-11 w-11 items-center justify-center rounded-full bg-white/15 hover:bg-white/25" : "flex h-11 w-11 items-center justify-center rounded-full bg-rose-600 hover:bg-rose-500"}>
      {children}
    </button>
  );
}

function DevicePick({ kind, value, onChange, devices }: { kind: MediaDeviceKind; value: string | undefined; onChange: (id: string) => void; devices: MediaDeviceInfo[] }) {
  const list = devices.filter((d) => d.kind === kind && d.deviceId);
  return (
    <select aria-label={kind === "audioinput" ? "Microphone" : "Camera"} value={value ?? ""} onChange={(e) => onChange(e.target.value)} disabled={!list.length}
      className="h-9 rounded-lg border border-white/15 bg-white/10 px-2 text-[13px] text-white">
      {list.length ? list.map((d) => <option key={d.deviceId} value={d.deviceId} className="text-black">{d.label || (kind === "audioinput" ? "Microphone" : "Camera")}</option>)
        : <option className="text-black">{kind === "audioinput" ? "No microphone found" : "No camera found"}</option>}
    </select>
  );
}

function PreviewVideo({ track }: { track: LocalVideoTrack }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);
  return <video ref={ref} muted playsInline autoPlay className="h-full w-full -scale-x-100 object-cover" />;
}

/** Camera preview and microphone level before joining. The tracks stop when the meeting starts. */
function usePreview(active: boolean, media: { mic: boolean; cam: boolean; micId?: string; camId?: string }, effect: Effect) {
  const [video, setVideo] = useState<LocalVideoTrack | null>(null);
  const [audio, setAudio] = useState<LocalAudioTrack | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [camError, setCamError] = useState<string | null>(null);
  const [level, setLevel] = useState(0);
  const tracks = useRef<{ v: LocalVideoTrack | null; a: LocalAudioTrack | null }>({ v: null, a: null });

  useEffect(() => {
    if (!active || !media.cam) {
      setVideo(null);
      return;
    }
    let t: LocalVideoTrack | null = null;
    let gone = false;
    createLocalVideoTrack({ deviceId: media.camId, resolution: { width: 1280, height: 720 } })
      .then((v) => {
        if (gone) return v.stop();
        t = v;
        tracks.current.v = v;
        setCamError(null);
        setVideo(v);
        void navigator.mediaDevices.enumerateDevices().then(setDevices);
      })
      .catch((e: Error) => setCamError(e.name === "NotAllowedError" ? "Allow the camera in your browser to be seen" : e.name === "NotFoundError" ? "No camera found" : "The camera could not start"));
    return () => {
      gone = true;
      t?.stop();
      tracks.current.v = null;
    };
  }, [active, media.cam, media.camId]);

  useEffect(() => {
    if (video && active) void applyEffect(video, effect).catch(() => {});
  }, [video, effect, active]);

  useEffect(() => {
    if (!active || !media.mic) {
      setAudio(null);
      setLevel(0);
      return;
    }
    let t: LocalAudioTrack | null = null;
    let gone = false;
    let raf = 0;
    let ctx: AudioContext | null = null;
    createLocalAudioTrack({ deviceId: media.micId, echoCancellation: true, noiseSuppression: true })
      .then((a) => {
        if (gone) return a.stop();
        t = a;
        tracks.current.a = a;
        setAudio(a);
        void navigator.mediaDevices.enumerateDevices().then(setDevices);
        try {
          ctx = new AudioContext();
          const an = ctx.createAnalyser();
          an.fftSize = 512;
          ctx.createMediaStreamSource(new MediaStream([a.mediaStreamTrack])).connect(an);
          const buf = new Uint8Array(an.fftSize);
          const loop = () => {
            an.getByteTimeDomainData(buf);
            let sum = 0;
            for (const v of buf) sum += ((v - 128) / 128) ** 2;
            setLevel(Math.sqrt(sum / buf.length) * 3);
            raf = requestAnimationFrame(loop);
          };
          loop();
        } catch {
          /* no level meter */
        }
      })
      .catch(() => setAudio(null));
    return () => {
      gone = true;
      cancelAnimationFrame(raf);
      void ctx?.close();
      t?.stop();
      tracks.current.a = null;
    };
  }, [active, media.mic, media.micId]);

  return {
    video,
    audio,
    devices,
    camError,
    level,
    micId: audio?.mediaStreamTrack.getSettings().deviceId,
    camId: video?.mediaStreamTrack.getSettings().deviceId,
    stop() {
      tracks.current.v?.stop();
      tracks.current.a?.stop();
    },
  };
}
