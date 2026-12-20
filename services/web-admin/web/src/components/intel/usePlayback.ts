import { useCallback, useEffect, useRef, useState } from "react";

/**
 * One clock for a call record: milliseconds from the start of the call. The player, the speaker timeline,
 * the transcript and the quality evidence all read and move this clock.
 *
 * When the call has a stored recording, the audio is the clock while the clock is inside the recorded part
 * (a recording starts when a person answers, `audioOffsetMs` into the call). Outside it, and for calls with
 * no audio at all (an AI agent's call, a recording that was removed), the clock runs by itself, so the
 * transcript can still be replayed line by line at the pace it was spoken.
 */
export interface Playback {
  posMs: number; totalMs: number; playing: boolean; rate: number;
  /** "audio": the recording is loaded and heard. "replay": no sound, the transcript is replayed at the pace it was spoken. */
  mode: "audio" | "replay";
  /** Why there is no sound although the call has a recording (the server's own words), once known. */
  audioError: string | null;
  toggle: () => void; play: () => void; pause: () => void; seek: (ms: number, opts?: { play?: boolean }) => void; setRate: (r: number) => void;
}

export function usePlayback({ src, totalMs, audioOffsetMs = 0 }: { src: string | null; totalMs: number; audioOffsetMs?: number }): Playback {
  const [posMs, setPos] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRateState] = useState(1);
  const [audioLenMs, setAudioLen] = useState(0);
  const [audioError, setAudioError] = useState<string | null>(null);
  // The recording is asked for when Play is first pressed, not when the record opens: every request for it
  // is written to the audit log as a playback.
  const [armed, setArmed] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const pos = useRef(0);
  const shown = useRef(0);
  const rateRef = useRef(1);
  const total = Math.max(1, totalMs);

  // The audio element lives outside the page: nothing to show, only to hear.
  useEffect(() => {
    setAudioLen(0);
    setAudioError(null);
    if (!src || !armed) { audio.current = null; return; }
    const a = new Audio();
    a.preload = "metadata";
    a.src = src;
    const onMeta = () => { if (Number.isFinite(a.duration) && a.duration > 0) setAudioLen(a.duration * 1000); };
    const onErr = async () => {
      setAudioLen(0);
      let why = "Your browser could not play this recording.";
      try {
        const r = await fetch(src, { headers: { range: "bytes=0-0" }, credentials: "same-origin" });
        if (!r.ok) {
          const p = await r.json().catch(() => null) as { detail?: string; title?: string } | null;
          why = p?.detail ?? p?.title ?? "This recording can't be played.";
        }
      } catch { /* keep the general reason */ }
      setAudioError(why);
    };
    a.addEventListener("loadedmetadata", onMeta);
    a.addEventListener("error", onErr);
    audio.current = a;
    return () => {
      a.pause();
      a.removeEventListener("loadedmetadata", onMeta);
      a.removeEventListener("error", onErr);
      a.removeAttribute("src");
      a.load();
      audio.current = null;
    };
  }, [src, armed]);
  useEffect(() => { setArmed(false); }, [src]);

  const hasAudio = audioLenMs > 0;
  const inAudio = useCallback((ms: number) => hasAudio && ms >= audioOffsetMs && ms < audioOffsetMs + audioLenMs - 50, [hasAudio, audioOffsetMs, audioLenMs]);

  // The exact position stays in a ref; the screen hears about it ten times a second, which is enough for
  // a playhead and far cheaper than drawing the record sixty times a second.
  const put = useCallback((ms: number, force = true) => {
    pos.current = ms;
    if (force || Math.abs(ms - shown.current) >= 100) {
      shown.current = ms;
      setPos(ms);
    }
  }, []);

  // The clock.
  useEffect(() => {
    if (!playing) { audio.current?.pause(); return; }
    let raf = 0, last = performance.now();
    const tick = (now: number) => {
      const a = audio.current;
      const dt = now - last;
      last = now;
      let next: number;
      if (a && inAudio(pos.current)) {
        if (a.paused) {
          a.playbackRate = rateRef.current;
          a.currentTime = Math.max(0, (pos.current - audioOffsetMs) / 1000);
          void a.play().catch(() => undefined);
          next = pos.current + dt * rateRef.current;
        } else {
          next = audioOffsetMs + a.currentTime * 1000;
        }
      } else {
        if (a && !a.paused) a.pause();
        next = pos.current + dt * rateRef.current;
      }
      if (next >= total) {
        put(total);
        setPlaying(false);
        return;
      }
      put(next, false);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); put(pos.current); };
  }, [playing, inAudio, audioOffsetMs, total, put]);

  const seek = useCallback((ms: number, opts?: { play?: boolean }) => {
    const to = Math.max(0, Math.min(total, ms));
    put(to);
    const a = audio.current;
    if (a && inAudio(to)) a.currentTime = (to - audioOffsetMs) / 1000;
    else a?.pause();
    if (opts?.play) { setArmed(true); setPlaying(true); }
  }, [total, put, inAudio, audioOffsetMs]);

  const play = useCallback(() => {
    if (pos.current >= total - 50) put(0);
    setArmed(true);
    setPlaying(true);
  }, [total, put]);
  const pause = useCallback(() => setPlaying(false), []);
  const toggle = useCallback(() => (playing ? pause() : play()), [playing, play, pause]);
  const setRate = useCallback((r: number) => {
    rateRef.current = r;
    setRateState(r);
    if (audio.current) audio.current.playbackRate = r;
  }, []);

  return { posMs, totalMs: total, playing, rate, mode: hasAudio ? "audio" : "replay", audioError, toggle, play, pause, seek, setRate };
}
