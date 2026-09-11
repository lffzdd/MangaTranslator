from __future__ import annotations

import secrets
import threading
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class Credential:
    provider: str
    secret: str


class CredentialVault:
    """Process-memory-only credential handles provisioned by the Tauri host."""

    def __init__(self) -> None:
        self._items: dict[str, Credential] = {}
        self._lock = threading.Lock()

    def provision(self, provider: str, secret: str) -> str:
        if not secret.strip():
            raise ValueError("credential must not be empty")
        handle = secrets.token_urlsafe(32)
        with self._lock:
            self._items[handle] = Credential(provider=provider.strip().lower(), secret=secret)
        return handle

    def resolve(self, handle: str | None, provider: str) -> Credential | None:
        if handle is None:
            return None
        with self._lock:
            credential = self._items.get(handle)
        if credential is None:
            raise KeyError("credential handle has expired")
        normalized = provider.strip().lower()
        aliases = {"openai": "chatgpt"}
        expected = aliases.get(normalized, normalized)
        actual = aliases.get(credential.provider, credential.provider)
        if actual != expected:
            raise ValueError("credential provider does not match job translator")
        return credential

    def revoke(self, handle: str) -> None:
        with self._lock:
            self._items.pop(handle, None)

    def clear(self) -> None:
        with self._lock:
            self._items.clear()
