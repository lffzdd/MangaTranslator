from __future__ import annotations

import secrets
import threading
from dataclasses import dataclass

from server.redaction import redact


@dataclass(frozen=True, slots=True)
class Credential:
    provider: str
    secret: str


class CredentialHandleError(Exception):
    """A credential handle could not be used for the requested job translator.

    Kept distinct from the bare KeyError/ValueError the vault used to raise so
    callers can tell "this handle is unknown or expired" apart from "this handle
    belongs to another provider" — the latter is what a UI sees when it sends a
    keychain profile id instead of an engine-minted handle.
    """

    def __str__(self) -> str:  # keeps KeyError's repr quotes out of job errors
        return str(self.args[0]) if self.args else ""


class CredentialHandleUnknown(CredentialHandleError, KeyError):
    """The handle was never minted here, or the engine process restarted."""


class CredentialProviderMismatch(CredentialHandleError, ValueError):
    """The handle is valid but was minted for a different provider."""


class CredentialVault:
    """Process-memory-only credential handles provisioned by the Tauri host."""

    def __init__(self, nonce: str | None = None) -> None:
        self._nonce = nonce
        self._items: dict[str, Credential] = {}
        self._lock = threading.Lock()

    def mask_values(self, text: str) -> str:
        """Also catch unlabelled credentials echoed by a provider."""
        with self._lock:
            values = [*self._items, *(item.secret for item in self._items.values())]
        if self._nonce:
            values.append(self._nonce)
        for value in sorted(values, key=len, reverse=True):
            text = text.replace(value, "[redacted]")
        return text

    def diagnostic(self, error: Exception) -> str:
        return redact(self.mask_values(str(error) or type(error).__name__))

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
            raise CredentialHandleUnknown(
                "credential handle is unknown or expired; the engine expects a handle minted by "
                "activate_key_profile, not a saved key profile id"
            )
        normalized = provider.strip().lower()
        aliases = {"openai": "chatgpt"}
        expected = aliases.get(normalized, normalized)
        actual = aliases.get(credential.provider, credential.provider)
        if actual != expected:
            raise CredentialProviderMismatch(
                f"credential was mounted for provider '{actual}' but the job translator is '{expected}'"
            )
        return credential

    def revoke(self, handle: str) -> None:
        with self._lock:
            self._items.pop(handle, None)

    def clear(self) -> None:
        with self._lock:
            self._items.clear()
