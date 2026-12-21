"""Managed local Antigravity CLI (`agy`) runtime for manga translation.

This module isolates all subprocess, custom-agent sandbox, stream-json protocol,
rotation, and cleanup mechanics behind a small async API so the translator
adapter and FastAPI server never manage CLI processes directly.

Design invariants:
- Uses only the user's unmodified local `agy` binary and existing CLI login;
  never touches OAuth tokens or user-global CLI settings.
- Runs every worker inside an isolated sandbox directory with a generated
  minimal `AGENT.md` (`mainAgent: true`, `excludeDefaultComponents: true`,
  `tools: []`) so default coding/browser tools and prompts are omitted.
- Keeps workers warm across pages via `--input-format stream-json` /
  `--output-format stream-json`, rotating automatically on turn/context caps or
  any protocol/parse failure, and deletes ephemeral conversation histories on
  worker close so long manga jobs never clutter `agy conversations`.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import time
import weakref
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .keys import ANTIGRAVITY_CLI_BIN, ANTIGRAVITY_MODEL

log = logging.getLogger(__name__)

# Rotate a persistent stream-json worker once it has processed enough pages or
# its single-turn input context has grown large enough that history outweighs
# startup amortization and risks context drift or auto-compaction.
DEFAULT_MAX_TURNS_PER_WORKER = 25
DEFAULT_MAX_TURN_INPUT_TOKENS = 18_000
DEFAULT_IDLE_TTL_SECONDS = 300.0
DEFAULT_INIT_TIMEOUT_SECONDS = 30.0
DEFAULT_TURN_TIMEOUT_SECONDS = 90.0
DEFAULT_PROBE_CACHE_SECONDS = 30.0
MAX_WORKERS_PER_KEY = 2
MAX_TOTAL_WORKERS = 3

# Recommended fast/value models surfaced first when `agy models` returns them.
_PREFERRED_MODEL_ORDER = (
    "gemini-helium-low",
    "gemini-4-hydrogen-low",
    "gemini-helium-medium",
    "gemini-4-hydrogen-medium",
    "claude-sonnet-5-5-low",
    "gemini-4-neon-low",
    "gemini-4-carbon-low",
)

_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_MODEL_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{2,}$")

_AUTH_ERROR_TOKENS = (
    "not logged in",
    "please log in",
    "run `agy login`",
    "agy login",
    "unauthenticated",
    "unauthorized",
    "authentication required",
    "authentication failed",
    "login required",
    "no active account",
    "invalid credentials",
    "missing credentials",
    "expired credentials",
    "credentials expired",
)
_AUTH_HTTP_RE = re.compile(r"\b(?:http|status|code|error)[\s:=]+(?:401|403)\b", re.IGNORECASE)

_RATE_LIMIT_TOKENS = (
    "rate limit",
    "ratelimit",
    "too many requests",
    "resource_exhausted",
    "quota exceeded",
    "out of quota",
    "limit exceeded",
    "weekly limit",
    "five hour limit",
    "5-hour limit",
)
_RATE_LIMIT_HTTP_RE = re.compile(r"\b(?:http|status|code|error)[\s:=]+429\b", re.IGNORECASE)
_STDERR_RING_MAX_BYTES = 16 * 1024


class AntigravityRuntimeError(RuntimeError):
    """Base error raised by the local Antigravity CLI runtime."""


class AntigravityCliUnavailableError(AntigravityRuntimeError):
    """The `agy` CLI binary could not be found on this machine."""


class AntigravityAuthError(AntigravityRuntimeError):
    """The `agy` CLI is installed but not signed in."""


class AntigravityRateLimitError(AntigravityRuntimeError):
    """The Antigravity subscription/service is rate-limiting or out of quota."""


class AntigravityProtocolError(AntigravityRuntimeError):
    """The `agy` CLI exited unexpectedly or returned an unparseable response."""


@dataclass(frozen=True, slots=True)
class AntigravityRuntimeStatus:
    available: bool
    logged_in: bool
    binary_path: str | None
    models: list[str] = field(default_factory=list)
    default_model: str | None = None
    hint: str | None = None
    checked_at: float = 0.0

    def to_api_dict(self) -> dict[str, Any]:
        return {
            "provider": "antigravity",
            "authMode": "external_cli",
            "available": self.available,
            "loggedIn": self.logged_in,
            "binaryPath": self.binary_path,
            "models": list(self.models),
            "defaultModel": self.default_model,
            "hint": self.hint,
        }


@dataclass(frozen=True, slots=True)
class AntigravityQuotaBucket:
    id: str
    name: str
    window: str
    remaining_fraction: float
    reset_time: str | None = None
    description: str | None = None

    def to_api_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "window": self.window,
            "remainingFraction": self.remaining_fraction,
            "remainingPct": round(self.remaining_fraction * 100.0, 2),
            "resetTime": self.reset_time,
            "description": self.description,
        }


@dataclass(frozen=True, slots=True)
class AntigravityQuotaGroup:
    id: str
    name: str
    description: str | None = None
    buckets: list[AntigravityQuotaBucket] = field(default_factory=list)

    def to_api_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "buckets": [b.to_api_dict() for b in self.buckets],
        }


@dataclass(frozen=True, slots=True)
class AntigravityQuotaSnapshot:
    available: bool
    fetched_at: int
    groups: list[AntigravityQuotaGroup] = field(default_factory=list)
    error: str | None = None
    checked_monotonic: float = 0.0

    def to_api_dict(self) -> dict[str, Any]:
        return {
            "provider": "antigravity",
            "available": self.available,
            "fetchedAt": self.fetched_at,
            "groups": [g.to_api_dict() for g in self.groups],
            "error": self.error,
        }


@dataclass(frozen=True, slots=True)
class AntigravityTurnResult:
    text: str
    conversation_id: str | None
    duration_seconds: float
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    turn_input_tokens: int
    turn_output_tokens: int = 0
    turn_cache_read_tokens: int = 0
    turn_thinking_tokens: int = 0


_SANDBOX_ROOT: Path | None = None
_PROBE_CACHE: AntigravityRuntimeStatus | None = None
_QUOTA_CACHE: AntigravityQuotaSnapshot | None = None
_QUOTA_INFLIGHT: asyncio.Task[AntigravityQuotaSnapshot] | None = None
DEFAULT_QUOTA_CACHE_SECONDS = 30.0


def get_cached_antigravity_quota() -> AntigravityQuotaSnapshot | None:
    """Return the latest in-memory quota snapshot without spawning a subprocess."""
    return _QUOTA_CACHE


def configure_antigravity_sandbox(root: Path | None) -> None:
    """Place generated custom agents and isolated worker cwd under app data."""
    global _SANDBOX_ROOT
    _SANDBOX_ROOT = root.resolve() if root is not None else None


def get_sandbox_root() -> Path:
    if _SANDBOX_ROOT is not None:
        return _SANDBOX_ROOT
    # Set by the engine at startup (server.api), without importing this module.
    configured = os.getenv("MANGA_TRANSLATOR_AGY_SANDBOX")
    if configured:
        return Path(configured).resolve()
    return (Path(tempfile.gettempdir()) / "manga-translator-agy-sandbox").resolve()


def invalidate_probe_cache() -> None:
    global _PROBE_CACHE
    _PROBE_CACHE = None


def resolve_agy_binary(explicit: str | None = None) -> str | None:
    """Locate the unmodified `agy` CLI binary, handling minimal GUI PATHs."""
    target = (explicit or ANTIGRAVITY_CLI_BIN or "agy").strip() or "agy"
    if os.path.sep in target or (os.path.altsep and os.path.altsep in target):
        candidate = Path(target).expanduser()
        return str(candidate) if candidate.is_file() else None

    found = shutil.which(target)
    if found:
        return found

    # Desktop apps launched from Finder/Dock/Start Menu often miss user-local
    # bin folders in PATH. Probe standard user install directories as fallback.
    home = Path.home()
    fallbacks: list[Path]
    if sys.platform == "win32":
        local_app_data = Path(os.getenv("LOCALAPPDATA", str(home / "AppData" / "Local")))
        fallbacks = [
            local_app_data / "Programs" / "antigravity" / f"{target}.exe",
            local_app_data / "Programs" / "antigravity-cli" / f"{target}.exe",
            home / ".local" / "bin" / f"{target}.exe",
            home / ".local" / "bin" / f"{target}.cmd",
        ]
    else:
        fallbacks = [
            home / ".local" / "bin" / target,
            Path("/opt/homebrew/bin") / target,
            Path("/usr/local/bin") / target,
        ]
    for path in fallbacks:
        if path.is_file() and os.access(path, os.X_OK):
            return str(path)
    return None


def parse_models_output(raw_stdout: str) -> list[str]:
    """Extract selectable translation model IDs from `agy models` stdout."""
    cleaned = _ANSI_ESCAPE_RE.sub("", raw_stdout or "")
    seen: set[str] = set()
    discovered: list[str] = []
    for raw_line in cleaned.splitlines():
        # Strip spinner carriage-return updates on the same terminal line.
        line = raw_line.split("\r")[-1].strip()
        if not line:
            continue
        first_token = line.split()[0].strip()
        if not _MODEL_ID_RE.match(first_token):
            continue
        lower = first_token.lower()
        # Multi-agent orchestrator presets are unsuitable for single-turn translation.
        if "orchestrator" in lower:
            continue
        if first_token not in seen:
            seen.add(first_token)
            discovered.append(first_token)

    preferred = [m for m in _PREFERRED_MODEL_ORDER if m in seen]
    rest = [m for m in discovered if m not in preferred]
    return preferred + rest


def classify_cli_error(message: str, *, default_exc: type[AntigravityRuntimeError] = AntigravityProtocolError) -> AntigravityRuntimeError:
    """Map raw `agy` error text into structured exception types."""
    text = (message or "").strip()
    lower = text.lower()
    if any(token in lower for token in _RATE_LIMIT_TOKENS) or _RATE_LIMIT_HTTP_RE.search(text):
        return AntigravityRateLimitError(
            f"Antigravity CLI 限流或配额不足 (429 rate limit / quota): {text}"
        )
    if any(token in lower for token in _AUTH_ERROR_TOKENS) or _AUTH_HTTP_RE.search(text):
        return AntigravityAuthError(
            f"本机 Antigravity CLI 尚未登录或会话已失效，请在终端运行 `agy login` 后重试。({text})"
        )
    return default_exc(text or "Antigravity CLI 返回了未知错误")


def ensure_agent_sandbox(sandbox_root: Path, system_prompt: str) -> tuple[Path, str]:
    """Create/update a minimal custom agent under an isolated sandbox root.

    Returns `(sandbox_root, agent_name)`.
    """
    sandbox_root.mkdir(parents=True, exist_ok=True)
    # A bare `.git` directory marks `sandbox_root` as the workspace boundary so
    # `agy` never walks upward into parent repositories to load unrelated rules.
    (sandbox_root / ".git").mkdir(exist_ok=True)

    normalized_prompt = system_prompt.strip()
    digest = hashlib.sha256(normalized_prompt.encode("utf-8")).hexdigest()[:12]
    agent_name = f"mt-{digest}"
    agent_dir = sandbox_root / ".agents" / "agents" / agent_name
    agent_dir.mkdir(parents=True, exist_ok=True)
    agent_file = agent_dir / "AGENT.md"

    content = (
        "---\n"
        f"name: {agent_name}\n"
        "description: Minimal manga dialogue translator with no external tools.\n"
        "mainAgent: true\n"
        "excludeDefaultComponents: true\n"
        "tools: []\n"
        "---\n\n"
        f"{normalized_prompt}\n"
    )
    existing = agent_file.read_text(encoding="utf-8") if agent_file.is_file() else None
    if existing != content:
        tmp_file = agent_dir / f".AGENT.{os.getpid()}.{time.monotonic_ns()}.tmp"
        tmp_file.write_text(content, encoding="utf-8")
        os.replace(tmp_file, agent_file)

    return sandbox_root, agent_name


def build_stream_json_command(
    binary: str,
    *,
    model: str,
    sandbox_root: Path,
    agent_name: str,
    print_timeout_seconds: int = 75,
) -> list[str]:
    """Build the unmodified `agy` stream-json invocation."""
    settings_override = json.dumps({"trustedWorkspaces": [str(sandbox_root)]}, ensure_ascii=False)
    return [
        binary,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--model",
        model,
        "--disable-slash-commands",
        "--sandbox",
        "--print-timeout",
        f"{max(10, int(print_timeout_seconds))}s",
        "--settings",
        settings_override,
        "--agent",
        agent_name,
    ]


async def _cleanup_conversation(binary: str, conversation_id: str | None) -> None:
    """Best-effort deletion of an ephemeral translation conversation."""
    if not conversation_id:
        return
    try:
        proc = await asyncio.create_subprocess_exec(
            binary,
            "conversations",
            "clean",
            "--yes",
            conversation_id,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            await asyncio.wait_for(proc.wait(), timeout=10.0)
        except asyncio.TimeoutError:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            with contextlib.suppress(Exception):
                await proc.wait()
    except Exception:
        log.debug("Could not clean up ephemeral agy conversation %s", conversation_id, exc_info=True)


async def probe_antigravity_runtime(
    *,
    force: bool = False,
    binary_override: str | None = None,
    timeout: float = 20.0,
) -> AntigravityRuntimeStatus:
    """Check whether `agy` is installed, signed in, and which models are available."""
    global _PROBE_CACHE
    now = time.monotonic()
    if (
        not force
        and binary_override is None
        and _PROBE_CACHE is not None
        and (now - _PROBE_CACHE.checked_at) < DEFAULT_PROBE_CACHE_SECONDS
    ):
        return _PROBE_CACHE

    binary = resolve_agy_binary(binary_override)
    if not binary:
        status = AntigravityRuntimeStatus(
            available=False,
            logged_in=False,
            binary_path=None,
            models=[],
            default_model=ANTIGRAVITY_MODEL,
            hint="未在本机检测到 Antigravity CLI（agy），请先安装并运行 `agy login`。",
            checked_at=now,
        )
        if binary_override is None:
            _PROBE_CACHE = status
        return status

    try:
        proc = await asyncio.create_subprocess_exec(
            binary,
            "models",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            with contextlib.suppress(Exception):
                await proc.wait()
            status = AntigravityRuntimeStatus(
                available=True,
                logged_in=False,
                binary_path=binary,
                models=[],
                default_model=ANTIGRAVITY_MODEL,
                hint="检测本机 `agy models` 超时，请检查网络或确认 `agy` 可在终端正常响应。",
                checked_at=now,
            )
            if binary_override is None:
                _PROBE_CACHE = status
            return status
    except OSError as exc:
        status = AntigravityRuntimeStatus(
            available=False,
            logged_in=False,
            binary_path=binary,
            models=[],
            default_model=ANTIGRAVITY_MODEL,
            hint=f"无法启动本机 `agy` CLI：{exc}",
            checked_at=now,
        )
        if binary_override is None:
            _PROBE_CACHE = status
        return status

    stdout = stdout_b.decode("utf-8", errors="replace")
    stderr = stderr_b.decode("utf-8", errors="replace").strip()
    models = parse_models_output(stdout)

    if proc.returncode == 0 and models:
        default_model = ANTIGRAVITY_MODEL if ANTIGRAVITY_MODEL in models else models[0]
        status = AntigravityRuntimeStatus(
            available=True,
            logged_in=True,
            binary_path=binary,
            models=models,
            default_model=default_model,
            hint=None,
            checked_at=now,
        )
    else:
        detail = _ANSI_ESCAPE_RE.sub("", stderr or stdout).strip()
        lower = detail.lower()
        if any(token in lower for token in _AUTH_ERROR_TOKENS) or proc.returncode != 0:
            hint = "已检测到本机 `agy` CLI，但尚未登录或无法拉取模型，请在终端运行 `agy login` 后点击刷新。"
            if detail:
                compact = detail.splitlines()[-1][:160]
                hint = f"{hint}（{compact}）"
        else:
            hint = "本机 `agy models` 未返回可用模型，请检查账号状态后重试。"
        status = AntigravityRuntimeStatus(
            available=True,
            logged_in=False,
            binary_path=binary,
            models=[],
            default_model=ANTIGRAVITY_MODEL,
            hint=hint,
            checked_at=now,
        )

    if binary_override is None:
        _PROBE_CACHE = status
    return status


def _quota_group_id(name: str) -> str:
    lower = name.strip().lower()
    if "gemini" in lower:
        return "gemini"
    if "claude" in lower or "gpt" in lower or "3p" in lower:
        return "claude_gpt"
    return re.sub(r"[^a-z0-9]+", "_", lower).strip("_") or "other"


def quota_group_for_model(model: str | None) -> str:
    m = (model or "").strip().lower()
    if m.startswith(("claude", "gpt", "o1", "o3", "o4")):
        return "claude_gpt"
    return "gemini"


def parse_usage_json_output(raw: str, *, fetched_at: int | None = None) -> AntigravityQuotaSnapshot:
    """Parse ``agy usage --json`` stdout into structured quota groups and buckets."""
    ts = int(fetched_at if fetched_at is not None else time.time() * 1000)
    cleaned = _ANSI_ESCAPE_RE.sub("", raw or "").strip()
    if not cleaned:
        return AntigravityQuotaSnapshot(available=False, fetched_at=ts, error="agy usage 未返回内容", checked_monotonic=time.monotonic())
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start < 0 or end <= start:
        return AntigravityQuotaSnapshot(available=False, fetched_at=ts, error="agy usage 输出不是有效 JSON", checked_monotonic=time.monotonic())
    try:
        payload = json.loads(cleaned[start : end + 1])
    except json.JSONDecodeError as exc:
        return AntigravityQuotaSnapshot(available=False, fetched_at=ts, error=f"解析 agy usage 失败：{exc}", checked_monotonic=time.monotonic())

    if str(payload.get("status") or "").upper() not in ("", "SUCCESS"):
        detail = str(payload.get("error") or payload.get("response") or payload.get("status"))
        return AntigravityQuotaSnapshot(available=False, fetched_at=ts, error=detail[:200], checked_monotonic=time.monotonic())

    cmd_data = ((payload.get("command") or {}).get("data") or {}) if isinstance(payload, dict) else {}
    raw_groups = cmd_data.get("groups") if isinstance(cmd_data, dict) else None
    if not isinstance(raw_groups, list):
        return AntigravityQuotaSnapshot(available=False, fetched_at=ts, error="agy usage 响应缺少 groups 字段", checked_monotonic=time.monotonic())

    groups: list[AntigravityQuotaGroup] = []
    for raw_group in raw_groups:
        if not isinstance(raw_group, dict):
            continue
        g_name = str(raw_group.get("name") or "").strip()
        if not g_name:
            continue
        g_id = _quota_group_id(g_name)
        g_desc = str(raw_group.get("description") or "").strip() or None
        buckets: list[AntigravityQuotaBucket] = []
        for raw_bucket in raw_group.get("buckets") or []:
            if not isinstance(raw_bucket, dict):
                continue
            b_id = str(raw_bucket.get("id") or "").strip()
            b_name = str(raw_bucket.get("name") or "").strip()
            b_window = str(raw_bucket.get("window") or "").strip().lower()
            frac_raw = raw_bucket.get("remaining_fraction")
            if frac_raw is None:
                continue
            try:
                frac = max(0.0, min(1.0, float(frac_raw)))
            except (TypeError, ValueError):
                continue
            buckets.append(
                AntigravityQuotaBucket(
                    id=b_id or f"{g_id}-{b_window}",
                    name=b_name or b_window,
                    window=b_window,
                    remaining_fraction=frac,
                    reset_time=str(raw_bucket.get("reset_time") or "").strip() or None,
                    description=str(raw_bucket.get("description") or "").strip() or None,
                )
            )
        groups.append(AntigravityQuotaGroup(id=g_id, name=g_name, description=g_desc, buckets=buckets))

    return AntigravityQuotaSnapshot(
        available=bool(groups),
        fetched_at=ts,
        groups=groups,
        error=None if groups else "未解析到额度分组信息",
        checked_monotonic=time.monotonic(),
    )


def compute_quota_delta(
    before: AntigravityQuotaSnapshot | None,
    after: AntigravityQuotaSnapshot | None,
    model: str | None,
) -> dict[str, Any] | None:
    """Compute 5-hour and weekly quota consumption between two snapshots for ``model``."""
    target_gid = quota_group_for_model(model)

    def _find_group(snap: AntigravityQuotaSnapshot | None) -> AntigravityQuotaGroup | None:
        if snap is None or not snap.available or not snap.groups:
            return None
        for g in snap.groups:
            if g.id == target_gid:
                return g
        return snap.groups[0]

    b_group = _find_group(before)
    a_group = _find_group(after)
    if b_group is None and a_group is None:
        return None

    ref_group = a_group or b_group
    assert ref_group is not None

    def _bucket(group: AntigravityQuotaGroup | None, window: str) -> AntigravityQuotaBucket | None:
        if group is None:
            return None
        for b in group.buckets:
            if b.window == window:
                return b
        return None

    def _window_delta(window: str) -> dict[str, Any] | None:
        bb = _bucket(b_group, window)
        ab = _bucket(a_group, window)
        if bb is None and ab is None:
            return None
        before_pct = round(bb.remaining_fraction * 100.0, 2) if bb is not None else None
        after_pct = round(ab.remaining_fraction * 100.0, 2) if ab is not None else None
        reset_time = (ab.reset_time if ab is not None else None) or (bb.reset_time if bb is not None else None)
        used_pct: float | None = None
        reset_occurred = False
        if bb is not None and ab is not None:
            if (
                bb.reset_time
                and ab.reset_time
                and bb.reset_time != ab.reset_time
                and ab.remaining_fraction > bb.remaining_fraction + 0.001
            ) or (ab.remaining_fraction > bb.remaining_fraction + 0.005):
                reset_occurred = True
            else:
                used_pct = round(max(0.0, bb.remaining_fraction - ab.remaining_fraction) * 100.0, 2)
        return {
            "beforeRemainingPct": before_pct,
            "afterRemainingPct": after_pct,
            "usedPct": used_pct,
            "resetTime": reset_time,
            "resetOccurred": reset_occurred,
        }

    return {
        "provider": "antigravity",
        "groupId": ref_group.id,
        "groupName": ref_group.name,
        "pending": False,
        "beforeAt": before.fetched_at if before is not None and before.available else None,
        "afterAt": after.fetched_at if after is not None and after.available else None,
        "fiveHour": _window_delta("5h"),
        "weekly": _window_delta("weekly"),
    }


async def _run_quota_subprocess(binary: str, timeout: float) -> AntigravityQuotaSnapshot:
    now_ts = int(time.time() * 1000)
    try:
        proc = await asyncio.create_subprocess_exec(
            binary,
            "usage",
            "--json",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            with contextlib.suppress(Exception):
                await proc.wait()
            return AntigravityQuotaSnapshot(
                available=False,
                fetched_at=now_ts,
                error="读取 `agy usage` 超时",
                checked_monotonic=time.monotonic(),
            )
    except OSError as exc:
        return AntigravityQuotaSnapshot(
            available=False,
            fetched_at=now_ts,
            error=f"无法启动 `agy usage`：{exc}",
            checked_monotonic=time.monotonic(),
        )
    stdout = stdout_b.decode("utf-8", errors="replace")
    stderr = stderr_b.decode("utf-8", errors="replace").strip()
    snap = parse_usage_json_output(stdout, fetched_at=now_ts)
    if not snap.available and stderr and not snap.error:
        return AntigravityQuotaSnapshot(
            available=False,
            fetched_at=now_ts,
            error=_ANSI_ESCAPE_RE.sub("", stderr)[:200],
            checked_monotonic=time.monotonic(),
        )
    return snap


async def fetch_antigravity_quota(
    *,
    force: bool = False,
    timeout: float = 15.0,
    binary_override: str | None = None,
) -> AntigravityQuotaSnapshot:
    """Query local `agy usage --json` for 5-hour & weekly subscription quota."""
    global _QUOTA_CACHE, _QUOTA_INFLIGHT
    now = time.monotonic()
    if (
        not force
        and binary_override is None
        and _QUOTA_CACHE is not None
        and (now - _QUOTA_CACHE.checked_monotonic) < DEFAULT_QUOTA_CACHE_SECONDS
    ):
        return _QUOTA_CACHE

    binary = binary_override or resolve_agy_binary()
    if not binary:
        snap = AntigravityQuotaSnapshot(
            available=False,
            fetched_at=int(time.time() * 1000),
            error="未在本机检测到 Antigravity CLI（agy）",
            checked_monotonic=now,
        )
        if binary_override is None:
            _QUOTA_CACHE = snap
        return snap

    if binary_override is not None:
        return await _run_quota_subprocess(binary, timeout)

    if _QUOTA_INFLIGHT is not None and not _QUOTA_INFLIGHT.done():
        return await asyncio.shield(_QUOTA_INFLIGHT)

    task = asyncio.create_task(_run_quota_subprocess(binary, timeout))
    _QUOTA_INFLIGHT = task
    try:
        snap = await task
        _QUOTA_CACHE = snap
        return snap
    finally:
        if _QUOTA_INFLIGHT is task:
            _QUOTA_INFLIGHT = None


class _AntigravityWorker:
    """One persistent `agy --input-format stream-json --output-format stream-json` process."""

    def __init__(
        self,
        *,
        binary: str,
        model: str,
        sandbox_root: Path,
        agent_name: str,
        max_turns: int = DEFAULT_MAX_TURNS_PER_WORKER,
        max_turn_input_tokens: int = DEFAULT_MAX_TURN_INPUT_TOKENS,
        idle_ttl_seconds: float = DEFAULT_IDLE_TTL_SECONDS,
        init_timeout: float = DEFAULT_INIT_TIMEOUT_SECONDS,
        turn_timeout: float = DEFAULT_TURN_TIMEOUT_SECONDS,
        subprocess_factory: Callable[..., Any] | None = None,
        cleanup_fn: Callable[[str, str | None], Any] | None = None,
    ) -> None:
        self.binary = binary
        self.model = model
        self.sandbox_root = sandbox_root
        self.agent_name = agent_name
        self.max_turns = max_turns
        self.max_turn_input_tokens = max_turn_input_tokens
        self.idle_ttl_seconds = idle_ttl_seconds
        self.init_timeout = init_timeout
        self.turn_timeout = turn_timeout
        self._subprocess_factory = subprocess_factory or asyncio.create_subprocess_exec
        self._cleanup_fn = cleanup_fn or _cleanup_conversation

        self._proc: asyncio.subprocess.Process | None = None
        self._stderr_chunks: deque[bytes] = deque()
        self._stderr_bytes = 0
        self._stderr_task: asyncio.Task[None] | None = None
        self.conversation_id: str | None = None
        self.turns = 0
        self.last_turn_input_tokens = 0
        self._prev_cumulative_input_tokens = 0
        self._prev_cumulative_output_tokens = 0
        self._prev_cumulative_cache_read_tokens = 0
        self._prev_cumulative_thinking_tokens = 0
        self.last_used_at = time.monotonic()
        self.closed = False

    @property
    def alive(self) -> bool:
        return not self.closed and self._proc is not None and self._proc.returncode is None

    def should_rotate(self, now: float | None = None) -> bool:
        if not self.alive:
            return True
        if self.turns >= self.max_turns:
            return True
        if self.last_turn_input_tokens >= self.max_turn_input_tokens:
            return True
        current = time.monotonic() if now is None else now
        if self.turns > 0 and (current - self.last_used_at) >= self.idle_ttl_seconds:
            return True
        return False

    async def start(self) -> None:
        if self._proc is not None:
            return
        cmd = build_stream_json_command(
            self.binary,
            model=self.model,
            sandbox_root=self.sandbox_root,
            agent_name=self.agent_name,
            print_timeout_seconds=max(15, int(self.turn_timeout) - 10),
        )
        try:
            self._proc = await self._subprocess_factory(
                *cmd,
                cwd=str(self.sandbox_root),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except FileNotFoundError as exc:
            self.closed = True
            raise AntigravityCliUnavailableError(
                "未在本机找到 `agy` CLI，请先安装 Antigravity CLI 并登录。"
            ) from exc

        assert self._proc.stdout is not None
        if self._proc.stderr is not None:
            self._stderr_task = asyncio.create_task(self._drain_stderr())
        try:
            await self._wait_for_init()
        except BaseException:
            await self.close(force_kill=True)
            raise
        self.last_used_at = time.monotonic()

    async def _drain_stderr(self) -> None:
        """Continuously drain stderr into a bounded ring buffer to prevent OS pipe deadlocks."""
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        stderr = proc.stderr
        try:
            while True:
                if hasattr(stderr, "read"):
                    chunk = await stderr.read(4096)
                else:
                    chunk = await stderr.readline()
                if not chunk:
                    return
                self._stderr_chunks.append(chunk)
                self._stderr_bytes += len(chunk)
                while self._stderr_bytes > _STDERR_RING_MAX_BYTES and len(self._stderr_chunks) > 1:
                    dropped = self._stderr_chunks.popleft()
                    self._stderr_bytes -= len(dropped)
                if self._stderr_bytes > _STDERR_RING_MAX_BYTES and len(self._stderr_chunks) == 1:
                    trimmed = self._stderr_chunks[0][-_STDERR_RING_MAX_BYTES:]
                    self._stderr_chunks[0] = trimmed
                    self._stderr_bytes = len(trimmed)
        except asyncio.CancelledError:
            raise
        except Exception:
            return

    async def _read_stderr_snippet(self) -> str:
        task = self._stderr_task
        if task is not None and not task.done():
            with contextlib.suppress(asyncio.TimeoutError, asyncio.CancelledError, Exception):
                await asyncio.wait_for(asyncio.shield(task), timeout=0.3)
        if not self._stderr_chunks:
            return ""
        raw = b"".join(self._stderr_chunks)
        return _ANSI_ESCAPE_RE.sub("", raw.decode("utf-8", errors="replace")).strip()

    async def _wait_for_init(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None
        deadline = time.monotonic() + self.init_timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise asyncio.TimeoutError(f"Antigravity CLI 在 {int(self.init_timeout)} 秒内未完成初始化")
            line_b = await asyncio.wait_for(self._proc.stdout.readline(), timeout=remaining)
            if not line_b:
                stderr = await self._read_stderr_snippet()
                raise classify_cli_error(
                    stderr or f"Antigravity CLI 初始化失败（退出码 {self._proc.returncode}）"
                )
            line = line_b.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(event, dict):
                continue
            ev_name = event.get("event")
            if ev_name == "init":
                cid = event.get("conversation_id")
                self.conversation_id = str(cid) if cid else None
                return
            if ev_name == "error":
                detail = str(event.get("error") or event.get("message") or event)
                raise classify_cli_error(detail)

    async def send_turn(self, prompt: str, *, timeout: float | None = None) -> AntigravityTurnResult:
        if not self.alive:
            raise AntigravityProtocolError("Antigravity CLI worker 已关闭")
        assert self._proc is not None and self._proc.stdin is not None and self._proc.stdout is not None

        effective_timeout = self.turn_timeout if timeout is None else timeout
        payload = json.dumps({"event": "user", "message": {"content": prompt}}, ensure_ascii=False) + "\n"
        try:
            self._proc.stdin.write(payload.encode("utf-8"))
            await self._proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError, OSError) as exc:
            stderr = await self._read_stderr_snippet()
            raise classify_cli_error(stderr or f"Antigravity CLI 管道已断开：{exc}") from exc

        deadline = time.monotonic() + effective_timeout
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise asyncio.TimeoutError(f"Antigravity CLI 单页翻译超过 {int(effective_timeout)} 秒未响应")
                line_b = await asyncio.wait_for(self._proc.stdout.readline(), timeout=remaining)
                if not line_b:
                    stderr = await self._read_stderr_snippet()
                    raise classify_cli_error(
                        stderr or f"Antigravity CLI 意外退出（退出码 {self._proc.returncode}）"
                    )
                line = line_b.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(event, dict):
                    continue
                ev_name = event.get("event")
                if ev_name == "error":
                    detail = str(event.get("error") or event.get("message") or event)
                    raise classify_cli_error(detail)
                if ev_name == "result":
                    result_obj = event.get("result")
                    if not isinstance(result_obj, dict):
                        raise AntigravityProtocolError("Antigravity CLI 返回了无效的 result 结构")
                    status = str(result_obj.get("status") or "").upper()
                    if status and status != "SUCCESS":
                        detail = str(result_obj.get("error") or result_obj.get("response") or status)
                        raise classify_cli_error(detail)

                    cid = result_obj.get("conversation_id") or self.conversation_id
                    if cid:
                        self.conversation_id = str(cid)
                    usage = result_obj.get("usage") if isinstance(result_obj.get("usage"), dict) else {}
                    cum_input = int(usage.get("input_tokens") or 0)
                    cum_output = int(usage.get("output_tokens") or 0)
                    cum_cache_read = int(usage.get("cache_read_tokens") or 0)
                    cum_thinking = int(usage.get("thinking_tokens") or 0)
                    # `stream-json` reports cumulative usage totals across turns in the session.
                    turn_input = max(0, cum_input - self._prev_cumulative_input_tokens) if cum_input >= self._prev_cumulative_input_tokens else cum_input
                    turn_output = max(0, cum_output - self._prev_cumulative_output_tokens) if cum_output >= self._prev_cumulative_output_tokens else cum_output
                    turn_cache_read = max(0, cum_cache_read - self._prev_cumulative_cache_read_tokens) if cum_cache_read >= self._prev_cumulative_cache_read_tokens else cum_cache_read
                    turn_thinking = max(0, cum_thinking - self._prev_cumulative_thinking_tokens) if cum_thinking >= self._prev_cumulative_thinking_tokens else cum_thinking
                    self._prev_cumulative_input_tokens = max(self._prev_cumulative_input_tokens, cum_input)
                    self._prev_cumulative_output_tokens = max(self._prev_cumulative_output_tokens, cum_output)
                    self._prev_cumulative_cache_read_tokens = max(self._prev_cumulative_cache_read_tokens, cum_cache_read)
                    self._prev_cumulative_thinking_tokens = max(self._prev_cumulative_thinking_tokens, cum_thinking)
                    self.last_turn_input_tokens = turn_input
                    self.turns += 1
                    self.last_used_at = time.monotonic()

                    text = str(result_obj.get("response") or "")
                    duration = float(result_obj.get("duration_seconds") or 0.0)
                    return AntigravityTurnResult(
                        text=text,
                        conversation_id=self.conversation_id,
                        duration_seconds=duration,
                        input_tokens=cum_input,
                        output_tokens=cum_output,
                        cache_read_tokens=cum_cache_read,
                        turn_input_tokens=turn_input,
                        turn_output_tokens=turn_output,
                        turn_cache_read_tokens=min(turn_cache_read, turn_input),
                        turn_thinking_tokens=turn_thinking,
                    )
        except asyncio.CancelledError:
            await self.close(force_kill=True)
            raise

    async def close(self, *, force_kill: bool = False) -> None:
        if self.closed:
            return
        self.closed = True
        proc = self._proc
        self._proc = None
        if proc is not None and proc.returncode is None:
            if not force_kill and proc.stdin is not None:
                with contextlib.suppress(Exception):
                    proc.stdin.close()
                with contextlib.suppress(asyncio.TimeoutError, Exception):
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
            if proc.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    proc.terminate()
                with contextlib.suppress(asyncio.TimeoutError, Exception):
                    await asyncio.wait_for(proc.wait(), timeout=3.0)
            if proc.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    proc.kill()
                with contextlib.suppress(Exception):
                    await proc.wait()

        stderr_task = self._stderr_task
        self._stderr_task = None
        if stderr_task is not None and not stderr_task.done():
            stderr_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await stderr_task

        cid = self.conversation_id
        self.conversation_id = None
        if cid:
            await self._cleanup_fn(self.binary, cid)


class AntigravityWorkerPool:
    """Bounded pool of warm `stream-json` workers keyed by `(model, agent_name)`."""

    def __init__(
        self,
        *,
        max_workers_per_key: int = MAX_WORKERS_PER_KEY,
        max_total_workers: int = MAX_TOTAL_WORKERS,
        max_turns: int = DEFAULT_MAX_TURNS_PER_WORKER,
        max_turn_input_tokens: int = DEFAULT_MAX_TURN_INPUT_TOKENS,
        idle_ttl_seconds: float = DEFAULT_IDLE_TTL_SECONDS,
        binary_resolver: Callable[[], str | None] | None = None,
        subprocess_factory: Callable[..., Any] | None = None,
        cleanup_fn: Callable[[str, str | None], Any] | None = None,
    ) -> None:
        self.max_workers_per_key = max(1, max_workers_per_key)
        self.max_total_workers = max(1, max_total_workers)
        self.max_turns = max_turns
        self.max_turn_input_tokens = max_turn_input_tokens
        self.idle_ttl_seconds = idle_ttl_seconds
        self._binary_resolver = binary_resolver or resolve_agy_binary
        self._subprocess_factory = subprocess_factory
        self._cleanup_fn = cleanup_fn

        self._idle: dict[tuple[str, str], deque[_AntigravityWorker]] = {}
        self._active: set[_AntigravityWorker] = set()
        self._lock: asyncio.Lock | None = None
        self._lock_loop: asyncio.AbstractEventLoop | None = None

    def _get_lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        if self._lock is None or self._lock_loop is not loop:
            self._lock = asyncio.Lock()
            self._lock_loop = loop
        return self._lock

    def _idle_count(self) -> int:
        return sum(len(bucket) for bucket in self._idle.values())

    async def _evict_oldest_idle_unlocked(self) -> _AntigravityWorker | None:
        oldest_key: tuple[str, str] | None = None
        oldest_ts = float("inf")
        for key, bucket in list(self._idle.items()):
            if not bucket:
                self._idle.pop(key, None)
                continue
            candidate = bucket[0]
            if candidate.last_used_at < oldest_ts:
                oldest_ts = candidate.last_used_at
                oldest_key = key
        if oldest_key is None:
            return None
        worker = self._idle[oldest_key].popleft()
        if not self._idle[oldest_key]:
            self._idle.pop(oldest_key, None)
        return worker

    async def _checkout(
        self,
        *,
        model: str,
        system_prompt: str,
        timeout: float,
    ) -> tuple[tuple[str, str], _AntigravityWorker]:
        binary = self._binary_resolver()
        if not binary:
            raise AntigravityCliUnavailableError(
                "未在本机检测到 Antigravity CLI（agy），请先安装并运行 `agy login`。"
            )
        sandbox_root, agent_name = ensure_agent_sandbox(get_sandbox_root(), system_prompt)
        key = (model, agent_name)
        stale_to_close: list[_AntigravityWorker] = []

        async with self._get_lock():
            bucket = self._idle.get(key)
            while bucket:
                candidate = bucket.pop()  # LIFO: keep the warmest worker hot
                if not candidate.should_rotate():
                    self._active.add(candidate)
                    if not bucket:
                        self._idle.pop(key, None)
                    worker = candidate
                    break
                stale_to_close.append(candidate)
            else:
                if bucket is not None and not bucket:
                    self._idle.pop(key, None)
                while len(self._active) + self._idle_count() >= self.max_total_workers:
                    evicted = await self._evict_oldest_idle_unlocked()
                    if evicted is None:
                        break
                    stale_to_close.append(evicted)
                worker = _AntigravityWorker(
                    binary=binary,
                    model=model,
                    sandbox_root=sandbox_root,
                    agent_name=agent_name,
                    max_turns=self.max_turns,
                    max_turn_input_tokens=self.max_turn_input_tokens,
                    idle_ttl_seconds=self.idle_ttl_seconds,
                    turn_timeout=timeout,
                    subprocess_factory=self._subprocess_factory,
                    cleanup_fn=self._cleanup_fn,
                )
                self._active.add(worker)

        for stale in stale_to_close:
            await stale.close()

        if not worker.alive:
            try:
                await worker.start()
            except BaseException:
                async with self._get_lock():
                    self._active.discard(worker)
                raise
        return key, worker

    async def _checkin(self, key: tuple[str, str], worker: _AntigravityWorker, *, discard: bool) -> None:
        to_close: list[_AntigravityWorker] = []
        async with self._get_lock():
            self._active.discard(worker)
            if discard or worker.should_rotate():
                to_close.append(worker)
            else:
                bucket = self._idle.setdefault(key, deque())
                if len(bucket) >= self.max_workers_per_key:
                    to_close.append(bucket.popleft())
                bucket.append(worker)
        for item in to_close:
            await item.close()

    async def run_turn(
        self,
        *,
        model: str,
        system_prompt: str,
        prompt: str,
        timeout: float = DEFAULT_TURN_TIMEOUT_SECONDS,
        validator: Callable[[str], Any] | None = None,
    ) -> tuple[AntigravityTurnResult, Any]:
        """Run one translation turn on a warm worker.

        If `validator` is supplied and raises, the worker is discarded so a
        malformed turn never contaminates future pages in the same session.
        """
        key, worker = await self._checkout(model=model, system_prompt=system_prompt, timeout=timeout)
        discard = False
        try:
            result = await worker.send_turn(prompt, timeout=timeout)
            parsed = validator(result.text) if validator is not None else result.text
            return result, parsed
        except BaseException:
            discard = True
            raise
        finally:
            await self._checkin(key, worker, discard=discard)

    async def close_key(self, model: str | None = None) -> None:
        to_close: list[_AntigravityWorker] = []
        async with self._get_lock():
            for key in list(self._idle):
                if model is None or key[0] == model:
                    bucket = self._idle.pop(key)
                    to_close.extend(bucket)
        for worker in to_close:
            await worker.close()

    async def close_all(self) -> None:
        to_close: list[_AntigravityWorker] = []
        async with self._get_lock():
            for bucket in self._idle.values():
                to_close.extend(bucket)
            self._idle.clear()
            to_close.extend(self._active)
            self._active.clear()
        for worker in to_close:
            with contextlib.suppress(Exception):
                await worker.close(force_kill=True)


_POOLS_BY_LOOP: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, AntigravityWorkerPool]" = weakref.WeakKeyDictionary()


def get_antigravity_pool() -> AntigravityWorkerPool:
    """Return the process-wide pool bound to the current running event loop."""
    loop = asyncio.get_running_loop()
    pool = _POOLS_BY_LOOP.get(loop)
    if pool is None:
        pool = AntigravityWorkerPool()
        _POOLS_BY_LOOP[loop] = pool
    return pool


async def close_antigravity_runtime() -> None:
    """Shut down any live Antigravity CLI workers on the current event loop."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    pool = _POOLS_BY_LOOP.pop(loop, None)
    if pool is not None:
        await pool.close_all()
