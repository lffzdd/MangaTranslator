"""Remove sensitive values from diagnostic text before storage or display."""

import re
from pathlib import Path


_AUTH = re.compile(r"(?i)\b(bearer|basic)[ \t]+[^\s,;'\"}\]]+")
_FIELD = re.compile(
    r"""(?ix)
    (\b(?:authorization|x-manga-translator-nonce|(?:x-)?(?:goog-)?api[-_]?key|
    access[-_]?token|refresh[-_]?token|token|secret|password|credentialHandle|key|nonce)
    \b['"]?\s*[:=]\s*)
    (?:"[^"\n]*"|'[^'\n]*'|[^\s&;,'"}\]]+)
    """
)
_TOKEN = re.compile(r"\b(?:sk-[\w-]{12,}|AIza[\w-]{30,})")
_HOME = re.compile(r"(?i)(?:[a-z]:[/\\]+users|/users|/home)[/\\]+[^/\\\n'\"<>:,]+")
_URL_LOGIN = re.compile(r"(?i)(https?://)[^/\s@]+@")
_LOCAL = str(Path.home())


def redact(text: str) -> str:
    text = _AUTH.sub(r"\1 [redacted]", text)
    text = _FIELD.sub(r"\1[redacted]", text)
    text = _TOKEN.sub("[redacted]", text)
    text = _URL_LOGIN.sub(r"\1[redacted]@", text)
    if len(_LOCAL) > 1:
        text = text.replace(_LOCAL, "~")
    return _HOME.sub("~", text)
