"""Historical Dashboard events come from the durable Gateway event stream."""

import asyncio
import json
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from nats.js.errors import NotFoundError
from ultimate_agents.agent.event_emitter import TaskEventEmitter
from ultimate_agents.dashboard.app import DashboardApp
from ultimate_agents.dashboard.event_history import list_event_history
from ultimate_agents.nats_worker import NatsWorker

TASK_ID = "task-history"


class FakeSubscription:
    def __init__(self, messages):
        self.messages = messages
        self.unsubscribed = False

    async def consumer_info(self):
        return SimpleNamespace(name="temporary-history")

    async def fetch(self, *, batch, timeout):
        del batch, timeout
        if self.messages:
            messages, self.messages = self.messages, []
            return messages
        raise asyncio.TimeoutError

    async def unsubscribe(self):
        self.unsubscribed = True


class FakeJetStream:
    def __init__(self):
        self.subject = None
        self.subscription = None
        self.deleted = None
        self.config = None

    async def stream_info(self, stream):
        assert stream == "AGENT_EVENTS"
        return SimpleNamespace(
            state=SimpleNamespace(first_seq=1, last_seq=2, messages=2)
        )

    async def pull_subscribe(self, subject, *, stream, config=None):
        assert stream == "AGENT_EVENTS"
        self.subject = subject
        self.config = config
        messages = [
            SimpleNamespace(
                data=json.dumps(
                    {"TaskCreated": {"task_id": TASK_ID, "description": "work"}}
                ).encode(),
                metadata=SimpleNamespace(timestamp=datetime(2026, 9, 24, 1, tzinfo=timezone.utc)),
                subject=f"task.{TASK_ID}",
            ),
            SimpleNamespace(
                data=json.dumps(
                    {
                        "SubtaskProgress": {
                            "task_id": TASK_ID,
                            "subtask_id": "s1",
                            "phase": "executing",
                            "percent": 50,
                        }
                    }
                ).encode(),
                metadata=SimpleNamespace(timestamp=datetime(2026, 9, 24, 2, tzinfo=timezone.utc)),
                subject=f"task.{TASK_ID}",
            ),
        ]
        self.subscription = FakeSubscription(messages)
        return self.subscription

    async def delete_consumer(self, stream, name):
        self.deleted = (stream, name)


class FakeNats:
    def __init__(self):
        self.js = FakeJetStream()

    def jetstream(self):
        return self.js


class MissingHistoryNats(FakeNats):
    def __init__(self):
        super().__init__()

        async def missing_stream(subject, *, stream):
            del subject, stream
            raise NotFoundError()

        self.js.pull_subscribe = missing_stream


@pytest.mark.asyncio
async def test_history_is_newest_first_and_keeps_subtask_and_timestamp():
    nats = FakeNats()
    result = await list_event_history(nats, task_id=TASK_ID, limit=1, offset=0)

    assert nats.js.subject == f"task.{TASK_ID}"
    assert result["total"] == 2
    assert result["events"][0] == {
        "timestamp": "2026-09-24T02:00:00+00:00",
        "type": "subtask_progress",
        "task_id": TASK_ID,
        "subtask_id": "s1",
        "data": {"subtask_id": "s1", "phase": "executing", "percent": 50},
    }
    assert nats.js.subscription.unsubscribed
    assert nats.js.deleted == ("AGENT_EVENTS", "temporary-history")
    assert result["truncated"] is False
    assert result["scanned"] == 2
    assert result["stream_total"] == 2


@pytest.mark.asyncio
async def test_history_rejects_an_unbounded_scan_window():
    nats = FakeNats()
    with pytest.raises(ValueError, match="must not exceed"):
        await list_event_history(nats, limit=500, offset=10**12)
    assert nats.js.subject is None


def test_rest_events_rejects_an_unbounded_scan_window():
    app = DashboardApp(orchestrator=None, nats_client=FakeNats())
    response = TestClient(app._app).get(
        "/dashboard/api/events", params={"limit": 500, "offset": 10**12}
    )
    assert response.status_code == 400
    assert "must not exceed" in response.json()["error"]


@pytest.mark.asyncio
async def test_gateway_dashboard_rpc_reads_durable_history():
    worker = NatsWorker(project_path="/tmp/test", mode="default")
    worker._orchestrator = SimpleNamespace()
    worker._nc = FakeNats()

    result = await worker._dash_listevents({"task_id": TASK_ID, "limit": 100, "offset": 0})

    assert result["total"] == 2
    assert result["events"][0]["type"] == "subtask_progress"


def test_rest_events_read_durable_history():
    nats = FakeNats()
    app = DashboardApp(orchestrator=None, nats_client=nats)

    client = TestClient(app._app)
    result = client.get("/dashboard/api/events", params={"task_id": TASK_ID}).json()

    assert result["total"] == 2
    assert result["events"][0]["type"] == "subtask_progress"


def test_rest_events_fall_back_when_stream_is_not_configured():
    app = DashboardApp(orchestrator=None, nats_client=MissingHistoryNats())
    app._event_log.appendleft({"task_id": TASK_ID, "type": "local_event"})

    result = TestClient(app._app).get("/dashboard/api/events", params={"task_id": TASK_ID}).json()

    assert result["total"] == 1
    assert result["events"][0]["type"] == "local_event"


class _Msg:
    """Minimal NATS message for the dashboard's event handler."""

    def __init__(self, payload):
        self.data = json.dumps(payload).encode()


def _emitter_app(emitter):
    # The dashboard reads the emitter off the orchestrator; no NATS client,
    # so every request takes the fallback union path.
    return DashboardApp(orchestrator=SimpleNamespace(event_emitter=emitter))


@pytest.mark.asyncio
async def test_fallback_events_are_deduped():
    # The NATS handler records the same event in the local log and in the
    # emitter's ring, so the fallback union used to return every NATS event
    # twice (measured: 2 events -> total 4). One row per recorded event.
    emitter = TaskEventEmitter()
    app = _emitter_app(emitter)
    for timestamp, event_type in (
        ("2026-09-24T01:00:00+00:00", "TaskCreated"),
        ("2026-09-24T02:00:00+00:00", "SubtaskProgress"),
    ):
        await app._handle_nats_event(
            _Msg({"timestamp": timestamp, "type": event_type, "task_id": TASK_ID})
        )
    await emitter.emit("LocalNote", task_id=TASK_ID)

    result = TestClient(app._app).get(
        "/dashboard/api/events", params={"task_id": TASK_ID}
    ).json()

    types = [e["type"] for e in result["events"]]
    assert result["total"] == 3
    assert sorted(types) == ["LocalNote", "SubtaskProgress", "TaskCreated"]


@pytest.mark.asyncio
async def test_fallback_events_are_newest_first():
    # The fallback concatenated the emitter buffer (oldest-first) before the
    # local log (newest-first), so the payload began with the oldest events.
    # One newest-first order, matching the durable history path.
    emitter = TaskEventEmitter()
    app = _emitter_app(emitter)
    for hour in (1, 2, 3):
        await app._handle_nats_event(
            _Msg(
                {
                    "timestamp": f"2026-09-24T0{hour}:00:00+00:00",
                    "type": f"ev{hour}",
                    "task_id": TASK_ID,
                }
            )
        )

    result = TestClient(app._app).get(
        "/dashboard/api/events", params={"task_id": TASK_ID}
    ).json()

    assert [e["type"] for e in result["events"]] == ["ev3", "ev2", "ev1"]


@pytest.mark.asyncio
async def test_fallback_offset_pages_one_ordered_list():
    emitter = TaskEventEmitter()
    app = _emitter_app(emitter)
    for hour in (1, 2, 3):
        await app._handle_nats_event(
            _Msg(
                {
                    "timestamp": f"2026-09-24T0{hour}:00:00+00:00",
                    "type": f"ev{hour}",
                    "task_id": TASK_ID,
                }
            )
        )
    client = TestClient(app._app)
    first = client.get(
        "/dashboard/api/events", params={"task_id": TASK_ID, "limit": 2}
    ).json()
    rest = client.get(
        "/dashboard/api/events", params={"task_id": TASK_ID, "limit": 2, "offset": 2}
    ).json()

    assert first["total"] == rest["total"] == 3
    # "offset: skip from the most recent" now applies to one list: page 1 is
    # the newest window, page 2 continues without repeats.
    assert [e["type"] for e in first["events"]] == ["ev3", "ev2"]
    assert [e["type"] for e in rest["events"]] == ["ev1"]


@pytest.mark.asyncio
async def test_history_reads_and_acknowledges_newest_tail_beyond_5000_messages():
    """The durable history is a recent window, not the oldest 5000 records."""
    from nats.js.api import DeliverPolicy

    total_messages = 5001
    next_to_deliver = {"value": 0}

    class AckMessage:
        def __init__(self, sequence: int):
            self.sequence = sequence
            self.acked = False
            self.data = json.dumps(
                {"TaskEvent": {"task_id": TASK_ID, "sequence": sequence}}
            ).encode()
            self.metadata = SimpleNamespace(
                timestamp=datetime(2026, 9, 24, 1, tzinfo=timezone.utc)
            )
            self.subject = f"task.{TASK_ID}"

        async def ack(self):
            self.acked = True

    messages = [AckMessage(sequence) for sequence in range(1, total_messages + 1)]

    class TailSubscription:
        def __init__(self, start_sequence: int):
            self.next_sequence = start_sequence
            self.unsubscribed = False

        async def consumer_info(self):
            return SimpleNamespace(name="temporary-tail")

        async def fetch(self, *, batch, timeout):
            del timeout
            if self.next_sequence > total_messages:
                raise asyncio.TimeoutError
            end = min(total_messages + 1, self.next_sequence + batch)
            batch_messages = messages[self.next_sequence - 1 : end - 1]
            self.next_sequence = end
            return batch_messages

        async def unsubscribe(self):
            self.unsubscribed = True

    class TailJetStream:
        def __init__(self):
            self.config = None
            self.subscription = None
            self.deleted = None

        async def stream_info(self, stream):
            assert stream == "AGENT_EVENTS"
            return SimpleNamespace(
                state=SimpleNamespace(
                    first_seq=1,
                    last_seq=total_messages,
                    messages=total_messages,
                )
            )

        async def pull_subscribe(self, subject, *, stream, config=None):
            assert subject == "task.>"
            assert stream == "AGENT_EVENTS"
            self.config = config
            self.subscription = TailSubscription(config.opt_start_seq)
            return self.subscription

        async def delete_consumer(self, stream, name):
            self.deleted = (stream, name)

    class TailNats:
        def __init__(self):
            self.js = TailJetStream()

        def jetstream(self):
            return self.js

    nats = TailNats()
    result = await list_event_history(nats, limit=1)

    assert nats.js.config.deliver_policy is DeliverPolicy.BY_START_SEQUENCE
    assert nats.js.config.opt_start_seq == 2
    assert [event["data"]["sequence"] for event in result["events"]] == [5001]
    assert result["total"] == 5000
    assert result["scanned"] == 5000
    assert result["stream_total"] == 5001
    assert result["truncated"] is True
    # Every fetched message (including those outside the requested page) was
    # acknowledged and the temporary consumer was removed.
    assert all(message.acked for message in messages[1:])
    assert not messages[0].acked  # sequence 1 is outside the newest window
    assert nats.js.subscription.unsubscribed is True
    assert nats.js.deleted == ("AGENT_EVENTS", "temporary-tail")
