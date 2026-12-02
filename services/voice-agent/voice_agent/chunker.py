"""Split streamed model text into sentences, so speech can start before the model finishes."""

from __future__ import annotations

import re

_END = re.compile(r"(.+?[.!?؟…](?:[\"')\]]*)(?:\s+|$))", re.S)
_SOFT = re.compile(r"(.+?[,;،؛:](?:\s+))", re.S)


class SentenceChunker:
    def __init__(self, soft_after: int = 120, first_soft_after: int = 60):
        self.buf = ""
        self.soft_after = soft_after
        self.first_soft_after = first_soft_after
        self.emitted = 0

    def push(self, text: str) -> list[str]:
        self.buf += text
        out = []
        while True:
            m = _END.match(self.buf)
            # A sentence end inside a number ("1.5") is not an end: require whitespace after it.
            if m and (m.end() < len(self.buf) or self.buf.endswith((" ", "\n"))):
                out.append(m.group(1).strip())
                self.buf = self.buf[m.end():]
                continue
            limit = self.first_soft_after if self.emitted + len(out) == 0 else self.soft_after
            if len(self.buf) >= limit:
                s = _SOFT.match(self.buf)
                if s and len(s.group(1)) >= 20:
                    out.append(s.group(1).strip())
                    self.buf = self.buf[s.end():]
                    continue
            break
        self.emitted += len(out)
        return [o for o in out if o]

    def flush(self) -> list[str]:
        rest, self.buf = self.buf.strip(), ""
        return [rest] if rest else []
