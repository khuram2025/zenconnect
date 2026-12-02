"""Voice activity detection on 20 ms frames.

`EnergyVAD` is the built-in detector: an adaptive noise floor plus hysteresis. It needs no model
and runs on any appliance. A neural VAD (Silero, WebRTC VAD) can replace it behind the same
`VAD` protocol; the session only consumes `VadEvent`s.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Protocol

from .audio import FRAME_MS, dbfs


class VadEvent(Enum):
    SPEECH_START = "speech_start"
    SPEECH_END = "speech_end"


class VAD(Protocol):
    speaking: bool

    def process(self, frame: bytes) -> VadEvent | None: ...

    def reset(self) -> None: ...


@dataclass
class EnergyVADConfig:
    # A frame is "loud" when it is this many dB above the noise floor and above the absolute minimum.
    margin_db: float = 12.0
    min_speech_dbfs: float = -45.0
    start_ms: int = 60  # loud frames in a row before SPEECH_START
    end_ms: int = 200  # quiet frames in a row before SPEECH_END (end of a speech burst, not of a turn)
    floor_init_dbfs: float = -60.0
    floor_rise_per_frame_db: float = 0.05  # floor tracks slowly upward in noise...
    floor_fall_per_frame_db: float = 1.0  # ...and quickly downward in silence


class EnergyVAD:
    def __init__(self, cfg: EnergyVADConfig | None = None, frame_ms: int = FRAME_MS):
        self.cfg = cfg or EnergyVADConfig()
        self.frame_ms = frame_ms
        self.reset()

    def reset(self) -> None:
        self.speaking = False
        self.floor = self.cfg.floor_init_dbfs
        self._loud = 0
        self._quiet = 0

    def process(self, frame: bytes) -> VadEvent | None:
        level = dbfs(frame)
        c = self.cfg
        loud = level > max(self.floor + c.margin_db, c.min_speech_dbfs)
        if not loud:
            # Track the noise floor only outside speech.
            if level < self.floor:
                self.floor = max(level, self.floor - c.floor_fall_per_frame_db)
            elif not self.speaking:
                self.floor = min(level, self.floor + c.floor_rise_per_frame_db)
        if loud:
            self._loud += 1
            self._quiet = 0
        else:
            self._quiet += 1
            self._loud = 0
        if not self.speaking and self._loud * self.frame_ms >= c.start_ms:
            self.speaking = True
            return VadEvent.SPEECH_START
        if self.speaking and self._quiet * self.frame_ms >= c.end_ms:
            self.speaking = False
            return VadEvent.SPEECH_END
        return None
