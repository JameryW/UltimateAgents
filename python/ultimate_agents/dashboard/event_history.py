"""Read task history from the Gateway's durable NATS event stream."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
from typing import Any

from nats.js.errors import NotFoundError

logger = logging.getLogger(__name__)

_TASK_ID_RE = re.compile(r"^[A-Za-z0-9_:-]{1,128}$")
MAX_HISTORY_MESSAGES = 5000


class EventHistoryUnavailableError(Exception):
    """The Gateway is not configured with a durable event stream."""


def _event_from_message(message: Any) -> dict[str, Any] | None:
    try:
        payload = json.loads(message.data)
    except (ValueError, TypeError, UnicodeDecodeError):
        logger.debug("Skipping malformed JetStream event message", exc_info=True)
        return None
    if not isinstance(payload, dict) or len(payload) != 1:
        return None
    name, fields = next(iter(payload.items()))
    if not isinstance(fields, dict):
        return None
    try:
        timestamp = message.metadata.timestamp.isoformat()
    except AttributeError:
        return None
    event_type = re.sub(r"(?<!^)(?=[A-Z])", "_", str(name)).lower()
    subject = str(getattr(message, "subject", "") or "")
    task_id = fields.get("task_id") or subject.removeprefix("task.")
    subtask_id = fields.get("subtask_id")
    data = {key: value for key, value in fields.items() if key != "task_id"}
    return {
        "timestamp": timestamp,
        "type": event_type,
        "task_id": task_id,
        "subtask_id": subtask_id,
        "data": data,
    }


async def _ack_safely(message: Any) -> None:
    """Acknowledge one consumed message; cleanup remains best-effort."""
    ack = getattr(message, "ack", None)
    if ack is None:
        return
    try:
        result = ack()
        if inspect.isawaitable(result):
            await result
    except Exception:
        logger.debug("Failed to acknowledge temporary history message", exc_info=True)


def _stream_window(info: Any, max_messages: int) -> tuple[int, int, int, int] | None:
    """Return ``(first_seq, last_seq, messages, start_seq)`` from stream info.

    ``None`` means the test/transport object does not expose stream metadata;
    production nats-py always does.
    """
    state = getattr(info, "state", None)
    if state is None:
        return None
    try:
        first_seq = int(getattr(state, "first_seq", 0) or 0)
        last_seq = int(getattr(state, "last_seq", 0) or 0)
        messages = int(getattr(state, "messages", 0) or 0)
    except (TypeError, ValueError):
        return None
    if last_seq <= 0 or messages <= 0:
        return (first_seq, last_seq, messages, 0)
    first_available = max(1, first_seq)
    start_seq = max(first_available, last_seq - max_messages + 1)
    return (first_seq, last_seq, messages, start_seq)


async def list_event_history(
    nats_client: Any,
    *,
    task_id: str = "",
    limit: int = 100,
    offset: int = 0,
) -> dict[str, Any]:
    """Return newest-first Gateway events from the recent durable window.

    The temporary consumer starts at the tail of ``AGENT_EVENTS`` (at most
    ``MAX_HISTORY_MESSAGES`` raw messages) rather than replaying the stream's
    oldest records. Messages are acknowledged as they are consumed. ``total``
    counts valid events *in that retained window*; when older matching history
    exists, ``truncated`` is true (and ``stream_total`` reports the stream's raw
    message count when the server supplies it).
    """
    cleaned_task_id = str(task_id or "").strip()
    if cleaned_task_id and not _TASK_ID_RE.fullmatch(cleaned_task_id):
        raise ValueError("invalid task_id")
    limit = max(0, min(int(limit), 500))
    offset = max(0, int(offset))
    if offset + limit > MAX_HISTORY_MESSAGES:
        raise ValueError(
            f"offset + limit must not exceed {MAX_HISTORY_MESSAGES} events"
        )
    max_messages = MAX_HISTORY_MESSAGES
    js = nats_client.jetstream()
    subject = f"task.{cleaned_task_id}" if cleaned_task_id else "task.>"
    info: Any = None
    stream_info = getattr(js, "stream_info", None)
    if callable(stream_info):
        try:
            info = await stream_info("AGENT_EVENTS")
        except NotFoundError as exc:
            raise EventHistoryUnavailableError from exc
    window = _stream_window(info, max_messages) if info is not None else None
    truncated = False
    stream_total: int | None = None
    consumer_config: Any = None
    if window is not None:
        first_seq, last_seq, stream_total, start_seq = window
        if start_seq == 0:
            return {
                "available": True,
                "events": [],
                "total": 0,
                "offset": offset,
                "limit": limit,
                "scanned": 0,
                "truncated": False,
                "stream_total": stream_total,
            }
        truncated = start_seq > max(1, first_seq)
        from nats.js.api import ConsumerConfig, DeliverPolicy

        consumer_config = ConsumerConfig(
            deliver_policy=DeliverPolicy.BY_START_SEQUENCE,
            opt_start_seq=start_seq,
        )
    try:
        if consumer_config is None:
            subscription = await js.pull_subscribe(subject, stream="AGENT_EVENTS")
        else:
            subscription = await js.pull_subscribe(
                subject,
                stream="AGENT_EVENTS",
                config=consumer_config,
            )
    except NotFoundError as exc:
        raise EventHistoryUnavailableError from exc
    consumer_name = None
    events: list[dict[str, Any]] = []
    fetched = 0
    try:
        consumer_name = (await subscription.consumer_info()).name
        while fetched < max_messages:
            batch_size = min(256, max_messages - fetched)
            try:
                messages = await subscription.fetch(batch=batch_size, timeout=0.2)
            except asyncio.TimeoutError:
                break
            if not messages:
                break
            fetched += len(messages)
            for message in messages:
                await _ack_safely(message)
                event = _event_from_message(message)
                if event is not None:
                    events.append(event)
    finally:
        try:
            await subscription.unsubscribe()
        except Exception:
            logger.debug("Failed to unsubscribe temporary JetStream consumer", exc_info=True)
        if consumer_name is not None:
            try:
                await js.delete_consumer("AGENT_EVENTS", consumer_name)
            except Exception:
                logger.debug(
                    "Failed to delete temporary JetStream consumer %s",
                    consumer_name,
                    exc_info=True,
                )

    events.reverse()
    result: dict[str, Any] = {
        "available": True,
        "events": events[offset : offset + limit],
        "total": len(events),
        "offset": offset,
        "limit": limit,
        "scanned": fetched,
        "truncated": truncated,
    }
    if stream_total is not None:
        result["stream_total"] = stream_total
    return result
