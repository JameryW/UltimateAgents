"""Shared self-compacting revocation list for signed Dashboard/Gateway tokens.

Both the Dashboard API (writer + REST verifier) and the Rust Gateway (verifier)
point at the same directory through ``UC_AUTH_REVOCATION_DIR``. Each logout
records ``<random jti> <unix expiry>`` under a cross-process lock; expired
entries are pruned on the next write via atomic replacement. Entries never
contain token material or credentials.
"""

from __future__ import annotations

import logging
import os
import re
import threading
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path

if os.name == "nt":  # pragma: no cover - platform specific
    import msvcrt
else:  # pragma: no cover - platform specific
    import fcntl

LOGGER = logging.getLogger(__name__)
REVOCATION_FILE_NAME = "revoked-tokens.log"
REVOCATION_DIR_ENV = "UC_AUTH_REVOCATION_DIR"
_MAX_LINE_BYTES = 256
_TOKEN_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")


def valid_token_id(value: object) -> bool:
    return isinstance(value, str) and bool(_TOKEN_ID_RE.fullmatch(value))


class AuthRevocationStore:
    """Cross-process revocation log (single append per logout, no token text)."""

    def __init__(self, directory: str | Path) -> None:
        self.directory = Path(directory)
        self.path = self.directory / REVOCATION_FILE_NAME
        self.lock_path = self.directory / f"{REVOCATION_FILE_NAME}.lock"
        self._lock = threading.Lock()
        self._writer_lock = threading.Lock()
        self._revoked: dict[str, int] = {}
        self._marker: tuple[int, int] | None = None
        self._loaded = False

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> AuthRevocationStore | None:
        env = os.environ if environ is None else environ
        directory = str(env.get(REVOCATION_DIR_ENV) or "").strip()
        return cls(directory) if directory else None

    def _ensure_directory(self) -> None:
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)

    @contextmanager
    def _exclusive_write(self) -> Iterator[None]:
        """Serialize log rewrites across threads and API worker processes."""
        with self._writer_lock:
            self._ensure_directory()
            with self.lock_path.open("a+b") as handle:
                if os.name == "nt":
                    if handle.seek(0, os.SEEK_END) == 0:
                        handle.write(b"\0")
                        handle.flush()
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
                    try:
                        yield
                    finally:
                        handle.seek(0)
                        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
                    try:
                        yield
                    finally:
                        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

    def revoke(self, token_id: object, expires_at: object, *, now: int | None = None) -> bool:
        """Persist one revocation, atomically pruning expired entries."""
        current = int(time.time() if now is None else now)
        if (
            not valid_token_id(token_id)
            or isinstance(expires_at, bool)
            or not isinstance(expires_at, int)
            or expires_at <= current
        ):
            return False
        entries: dict[str, int] = {}
        temporary = self.directory / f".revoked-tokens.{os.getpid()}.{threading.get_ident()}.tmp"
        try:
            with self._exclusive_write():
                # Merge from disk rather than trusting our process cache so a
                # second API worker's revocations survive this compaction.
                try:
                    with self.path.open("rb") as stream:
                        for _ in range(1_000_000):
                            line = stream.readline(_MAX_LINE_BYTES + 1)
                            if not line:
                                break
                            if len(line) > _MAX_LINE_BYTES or not line.endswith(b"\n"):
                                continue
                            parts = line.strip().split()
                            if len(parts) != 2:
                                continue
                            try:
                                existing_id = parts[0].decode("ascii")
                                existing_expiry = int(parts[1])
                            except (UnicodeDecodeError, ValueError):
                                continue
                            if valid_token_id(existing_id) and existing_expiry > current:
                                entries[existing_id] = existing_expiry
                except FileNotFoundError:
                    pass
                entries[str(token_id)] = int(expires_at)
                descriptor = os.open(
                    str(temporary),
                    os.O_WRONLY | os.O_CREAT | os.O_TRUNC,
                    0o600,
                )
                with os.fdopen(descriptor, "wb") as output:
                    for entry_id in sorted(entries):
                        output.write(f"{entry_id} {entries[entry_id]}\n".encode("ascii"))
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(temporary, self.path)
        except OSError as exc:
            LOGGER.warning("unable to persist auth revocation: %s", type(exc).__name__)
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
            return False
        with self._lock:
            self._revoked = entries
            self._marker = None
            self._loaded = False
        return True

    def _refresh_locked(self, current: int) -> None:
        try:
            info = self.path.stat()
            marker = (info.st_mtime_ns, info.st_size)
        except FileNotFoundError:
            self._revoked.clear()
            self._marker = None
            self._loaded = True
            return
        except OSError as exc:
            LOGGER.warning("unable to inspect auth revocations: %s", type(exc).__name__)
            self._revoked = {key: value for key, value in self._revoked.items() if value > current}
            return
        if self._loaded and marker == self._marker:
            self._revoked = {key: value for key, value in self._revoked.items() if value > current}
            return
        refreshed: dict[str, int] = {}
        try:
            with self.path.open("rb") as stream:
                for _ in range(1_000_000):
                    line = stream.readline(_MAX_LINE_BYTES + 1)
                    if not line:
                        break
                    if len(line) > _MAX_LINE_BYTES or not line.endswith(b"\n"):
                        continue
                    parts = line.strip().split()
                    if len(parts) != 2:
                        continue
                    try:
                        token_id = parts[0].decode("ascii")
                        expires_at = int(parts[1])
                    except (UnicodeDecodeError, ValueError):
                        continue
                    if valid_token_id(token_id) and expires_at > current:
                        refreshed[token_id] = expires_at
        except OSError as exc:
            LOGGER.warning("unable to read auth revocations: %s", type(exc).__name__)
            return
        self._revoked = refreshed
        self._marker = marker
        self._loaded = True

    def is_revoked(self, token_id: object, *, now: int | None = None) -> bool:
        if not valid_token_id(token_id):
            return False
        current = int(time.time() if now is None else now)
        with self._lock:
            self._refresh_locked(current)
            expires_at = self._revoked.get(str(token_id))
            return expires_at is not None and expires_at > current
