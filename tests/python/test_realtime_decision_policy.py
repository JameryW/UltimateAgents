"""Tests for the Valen decision policy and lightweight HTTP framing."""

from __future__ import annotations

import http.client
import json
import socket
import threading
import time
from typing import Any

import pytest
from ultimate_agents.realtime.decision_policy import (
    build_decision,
    build_model_request,
    build_questions,
    extract_click_target,
)
from ultimate_agents.realtime.decision_server import (
    InferenceCancelledError,
    InferenceGate,
    InferenceQueueFullError,
    InferenceWaitCancelledError,
    ValenDecisionEngine,
    create_server,
)


def _result(intent: str = "new_instruction", confidence: float = 0.88, bbox: Any = None) -> dict:
    answers: list[dict[str, Any]] = [
        {"name": "task_intent", "type": "choice", "choice": intent, "confidence": confidence}
    ]
    if bbox is not None:
        answers.append({"name": "target_bbox", "type": "bbox", **bbox})
    return {"model": "valen-cua-preview-v2", "answers": answers}


class TestClickTargetExtraction:
    def test_english_click_phrases(self) -> None:
        assert extract_click_target("Click on the Appearance button.") == "Appearance"
        assert extract_click_target("click Save") == "Save"
        assert extract_click_target("Please select the “Privacy” tab.") == "Privacy"
        assert extract_click_target("tap on 'Done'") == "Done"

    def test_chinese_click_phrases(self) -> None:
        assert extract_click_target("点击「外观」按钮。") == "外观"
        assert extract_click_target("请点击一下 Save 按钮") == "Save"
        assert extract_click_target("单击 确定") == "确定"
        assert extract_click_target("选择 Privacy 选项") == "Privacy"

    def test_non_click_and_keyboard_instructions_are_not_grounded(self) -> None:
        for instruction in (
            "Open the settings",
            "Press Enter",
            "Type hello world",
            "暂停",
            "把这两步换一下",
            "click",
            "点击",
            "   ",
        ):
            assert extract_click_target(instruction) is None, instruction


class TestDecisionPolicy:
    def test_questions_include_grounding_only_for_click_instructions(self) -> None:
        click_questions = build_questions("Click on Appearance")
        assert [question["name"] for question in click_questions] == [
            "task_intent",
            "target_bbox",
        ]
        target = click_questions[1]
        assert target["type"] == "bbox"
        assert target["image"] == 0
        assert "Appearance" in target["instructions"]

        simple_questions = build_questions("Open the settings")
        assert [question["name"] for question in simple_questions] == ["task_intent"]

    def test_model_request_places_instruction_and_image_in_one_user_message(self) -> None:
        request = build_model_request(
            "Click on Save", "data:image/png;base64,AAAA"
        )
        content = request["input"][0]["content"]
        assert request["input"][0]["role"] == "user"
        assert content[0] == {"type": "input_text", "text": "Click on Save"}
        assert content[1]["image_url"] == "data:image/png;base64,AAAA"
        assert {"type": "input_image", "image_url": "data:image/png;base64,AAAA"} == content[1]
        assert request["questions"][1]["name"] == "target_bbox"

    def test_high_confidence_click_emits_move_and_click_in_original_pixels(self) -> None:
        result = _result(
            bbox={"bbox": [0.40, 0.20, 0.60, 0.30], "point": [0.50, 0.25], "confidence": 0.77}
        )
        decision = build_decision(result, "Click on Appearance", (200, 100))
        assert decision["action"] == "click"
        assert decision["intent"] == "new_instruction"
        assert decision["confidence"] == 0.88
        assert decision["pixel"] == {"x": 100, "y": 25}
        assert decision["commands"] == [
            {"type": "computer.move", "x": {"absolute": 100}, "y": {"absolute": 25}},
            {"type": "computer.click", "button": "left"},
        ]
        assert decision["target"]["bbox"] == [0.4, 0.2, 0.6, 0.3]

    def test_original_size_and_one_pixel_edge_are_handled(self) -> None:
        result = _result(
            bbox={"bbox": [0.0, 0.0, 0.01, 0.01], "point": [0.0, 1.0], "confidence": 0.9}
        )
        decision = build_decision(result, "点击 左上角", (1, 1))
        assert decision["pixel"] == {"x": 0, "y": 0}
        decision = build_decision(result, "点击 左上角", (1000, 600))
        assert decision["pixel"] == {"x": 0, "y": 599}

    @pytest.mark.parametrize(
        ("result", "instruction", "reason"),
        [
            (
                _result(
                    bbox={
                        "bbox": [0.4, 0.2, 0.6, 0.3],
                        "point": [0.5, 0.25],
                        "confidence": 0.10,
                    }
                ),
                "Click on Appearance",
                "low_grounding_confidence",
            ),
            (
                _result(
                    intent="background",
                    bbox={
                        "bbox": [0.4, 0.2, 0.6, 0.3],
                        "point": [0.5, 0.25],
                        "confidence": 0.99,
                    },
                ),
                "Click on Appearance",
                "intent_not_actionable",
            ),
            (
                _result(
                    confidence=0.05,
                    bbox={
                        "bbox": [0.4, 0.2, 0.6, 0.3],
                        "point": [0.5, 0.25],
                        "confidence": 0.99,
                    },
                ),
                "Click on Appearance",
                "low_intent_confidence",
            ),
        ],
    )
    def test_low_confidence_non_actionable_and_non_click_fall_back_to_label(
        self, result: dict, instruction: str, reason: str
    ) -> None:
        decision = build_decision(result, instruction, (800, 600))
        assert decision["action"] == "label"
        assert decision["commands"][0]["type"] == "computer.label"
        assert decision["commands"][0]["text"].startswith("Decision:")
        assert "click not issued" in decision["commands"][0]["text"]
        assert decision["pixel"] is None
        if reason == "low_grounding_confidence":
            assert decision["fallback_reason"] == reason
            assert "low target confidence" in decision["commands"][0]["text"]
        elif reason == "intent_not_actionable":
            assert decision["fallback_reason"] == reason
            assert "background" in decision["commands"][0]["text"]
        else:
            assert decision["fallback_reason"] == reason
            assert "low intent confidence" in decision["commands"][0]["text"]

    def test_non_click_instruction_produces_display_only_label(self) -> None:
        result = _result(intent="new_instruction", confidence=0.91)
        decision = build_decision(result, "把窗口切换一下", (1280, 720))
        assert decision["action"] == "label"
        assert decision["fallback_reason"] == "not_a_click_instruction"
        assert decision["target_query"] is None
        assert decision["commands"] == [
            {"type": "computer.label", "text": "Decision: new instruction (91%)"}
        ]

    def test_click_requires_grounding_answer_and_valid_boxes(self) -> None:
        with pytest.raises(ValueError, match="target_bbox"):
            build_decision(_result(), "Click Save", (800, 600))
        for bad in (
            [0.6, 0.2, 0.4, 0.3],
            [-0.1, 0.0, 0.5, 0.5],
            [0.0, 0.0, 1.1, 1.0],
            [0.0, 0.0, 1.0],
            [True, 0.0, 1.0, 1.0],
        ):
            result = _result(bbox={"bbox": bad, "point": [0.5, 0.5], "confidence": 0.9})
            with pytest.raises(ValueError):
                build_decision(result, "Click Save", (800, 600))
        result = _result(bbox={"bbox": [0.2, 0.2, 0.4, 0.4], "confidence": 0.9})
        decision = build_decision(result, "Click Save", (100, 100))
        assert decision["target"]["point"] == [0.3, 0.3]
        with pytest.raises(ValueError, match="task_intent"):
            build_decision({"answers": []}, "Click Save", (100, 100))
        with pytest.raises(ValueError, match="unknown intent"):
            build_decision(_result(intent="hallucinated"), "Open", (100, 100))
        with pytest.raises(ValueError, match="original_size"):
            build_decision(_result(), "Open", (0, 100))

    def test_answers_mapping_format_is_supported(self) -> None:
        result = {
            "answers": {
                "task_intent": {"choice": "correction", "confidence": 0.7},
                "target_bbox": {
                    "bbox": [0.1, 0.1, 0.2, 0.2],
                    "point": [0.15, 0.15],
                    "confidence": 0.6,
                },
            }
        }
        decision = build_decision(result, "click OK", (100, 200))
        assert decision["action"] == "click"
        assert decision["intent"] == "correction"


class _FakeEngine:
    def __init__(self, fail_with: Exception | None = None) -> None:
        self.fail_with = fail_with
        self.requests: list[dict] = []

    def health(self) -> dict:
        return {"loaded": True, "model": "valen-cua-preview-v2", "quantization": "4bit"}

    def infer(self, body: dict) -> dict:
        self.requests.append(body)
        if self.fail_with is not None:
            raise self.fail_with
        return {"action": "label", "intent": "background", "commands": []}


class _BlockingEngine(_FakeEngine):
    def __init__(self) -> None:
        super().__init__()
        self.started = threading.Event()
        self.release = threading.Event()
        self.calls = 0

    def infer(self, body: dict) -> dict:
        self.calls += 1
        self.started.set()
        if not self.release.wait(timeout=5):
            raise RuntimeError("test engine release timed out")
        return super().infer(body)


class _CancellableBlockingEngine(_FakeEngine):
    supports_cancellation = True

    def __init__(self) -> None:
        super().__init__()
        self.calls = 0
        self.started = threading.Event()
        self.cancel_seen = threading.Event()

    def infer(self, body: dict, *, cancel_event: Any = None) -> dict:
        self.calls += 1
        if self.calls == 1:
            self.started.set()
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                if cancel_event is not None and cancel_event.is_set():
                    self.cancel_seen.set()
                    raise InferenceCancelledError("caller disconnected during model inference")
                time.sleep(0.01)
            raise RuntimeError("test cancellation was not delivered")
        return super().infer(body)


class _RunningServer:
    def __init__(
        self, engine: Any, max_body_bytes: int = 1024 * 1024, max_pending: int = 8
    ) -> None:
        self.server = create_server(
            engine,
            "127.0.0.1",
            0,
            max_body_bytes=max_body_bytes,
            max_pending=max_pending,
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self) -> _RunningServer:
        self.thread.start()
        return self

    def __exit__(self, *args: Any) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def request(
        self, method: str, path: str, body: bytes | None = None, headers: dict | None = None
    ) -> tuple[int, dict]:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            raw = response.read()
            return response.status, json.loads(raw.decode("utf-8"))
        finally:
            connection.close()


class TestDecisionHttpService:
    def test_health_and_decide_routes_with_injected_engine(self) -> None:
        engine = _FakeEngine()
        with _RunningServer(engine) as running:
            status, body = running.request("GET", "/health")
            assert status == 200
            assert body["status"] == "ok"
            assert body["model"] == "valen-cua-preview-v2"

            payload = {"instruction": "Click Save", "frame": {"image_base64": "AAAA"}}
            status, body = running.request(
                "POST",
                "/v1/decide",
                body=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            assert status == 200
            assert body["action"] == "label"
            assert engine.requests == [payload]

    def test_invalid_json_routes_engine_errors_and_oversize_bodies(self) -> None:
        with _RunningServer(_FakeEngine()) as running:
            status, body = running.request("GET", "/unknown")
            assert status == 404
            assert body["error"]["code"] == "not_found"

            status, body = running.request(
                "POST", "/v1/decide", body=b"{not-json", headers={"Content-Length": "9"}
            )
            assert status == 400
            assert body["error"]["code"] == "invalid_json"

            status, body = running.request("POST", "/v1/decide", body=b"[]")
            assert status == 400
            assert body["error"]["code"] == "invalid_request"

        with _RunningServer(_FakeEngine(ValueError("bad frame"))) as running:
            status, body = running.request(
                "POST",
                "/v1/decide",
                body=b'{"instruction":"click","frame":{}}',
                headers={"Content-Type": "application/json"},
            )
            assert status == 400
            assert body["error"] == {"code": "invalid_request", "message": "bad frame"}

        with _RunningServer(_FakeEngine(RuntimeError("secret details"))) as running:
            status, body = running.request(
                "POST",
                "/v1/decide",
                body=b'{"instruction":"click","frame":{}}',
                headers={"Content-Type": "application/json"},
            )
            assert status == 500
            assert body["error"]["code"] == "inference_failed"
            assert "secret details" not in json.dumps(body)

        with _RunningServer(_FakeEngine(), max_body_bytes=16) as running:
            status, body = running.request(
                "POST",
                "/v1/decide",
                body=b"x" * 64,
                headers={"Content-Type": "application/json"},
            )
            assert status == 413
            assert body["error"]["code"] == "payload_too_large"

    def test_queued_caller_that_disconnects_never_reaches_the_model(self) -> None:
        engine = _BlockingEngine()
        payload = json.dumps(
            {"instruction": "Click Save", "frame": {"image_base64": "AAAA"}}
        ).encode("utf-8")
        with _RunningServer(engine, max_pending=2) as running:
            first_result: list[tuple[int, dict]] = []

            def first_request() -> None:
                first_result.append(
                    running.request(
                        "POST",
                        "/v1/decide",
                        body=payload,
                        headers={"Content-Type": "application/json"},
                    )
                )

            first = threading.Thread(target=first_request)
            first.start()
            assert engine.started.wait(timeout=2)

            # Occupy the single pending slot, then abandon that HTTP client.
            conn = http.client.HTTPConnection("127.0.0.1", running.port, timeout=5)
            conn.request(
                "POST",
                "/v1/decide",
                body=payload,
                headers={"Content-Type": "application/json"},
            )
            deadline = time.monotonic() + 2
            while running.server.inference_gate.pending < 1 and time.monotonic() < deadline:
                time.sleep(0.01)
            assert running.server.inference_gate.pending == 1
            conn.close()
            deadline = time.monotonic() + 2
            while running.server.inference_gate.pending > 0 and time.monotonic() < deadline:
                time.sleep(0.01)
            assert running.server.inference_gate.pending == 0, "disconnect removes the waiter"

            engine.release.set()
            first.join(timeout=3)
            assert not first.is_alive()
            assert first_result and first_result[0][0] == 200
            assert engine.calls == 1, "the abandoned queued request was never inferred"

            # The gate recovers and serves a later request normally.
            status, body = running.request(
                "POST",
                "/v1/decide",
                body=payload,
                headers={"Content-Type": "application/json"},
            )
            assert status == 200
            assert body["action"] == "label"
            assert engine.calls == 2

    def test_full_inference_queue_returns_429(self) -> None:
        engine = _BlockingEngine()
        payload = json.dumps(
            {"instruction": "Click Save", "frame": {"image_base64": "AAAA"}}
        ).encode("utf-8")
        with _RunningServer(engine, max_pending=1) as running:
            first = threading.Thread(
                target=lambda: running.request(
                    "POST",
                    "/v1/decide",
                    body=payload,
                    headers={"Content-Type": "application/json"},
                )
            )
            first.start()
            assert engine.started.wait(timeout=2)

            waiter_result: list[tuple[int, dict] | Exception] = []

            def waiting_request() -> None:
                try:
                    waiter_result.append(
                        running.request(
                            "POST",
                            "/v1/decide",
                            body=payload,
                            headers={"Content-Type": "application/json"},
                        )
                    )
                except Exception as exc:  # pragma: no cover - timeout path is a test failure
                    waiter_result.append(exc)

            waiter = threading.Thread(target=waiting_request)
            waiter.start()
            deadline = time.monotonic() + 2
            while running.server.inference_gate.pending < 1 and time.monotonic() < deadline:
                time.sleep(0.01)
            assert running.server.inference_gate.pending == 1
            status, body = running.request(
                "POST",
                "/v1/decide",
                body=payload,
                headers={"Content-Type": "application/json"},
            )
            assert status == 429
            assert body["error"]["code"] == "inference_busy"

            engine.release.set()
            first.join(timeout=3)
            waiter.join(timeout=3)
            assert not first.is_alive() and not waiter.is_alive()
            assert isinstance(waiter_result[0], tuple) and waiter_result[0][0] == 200
            assert engine.calls == 2

    def test_running_inference_is_cancelled_when_client_disconnects(self) -> None:
        engine = _CancellableBlockingEngine()
        payload = json.dumps(
            {"instruction": "Click Save", "frame": {"image_base64": "AAAA"}}
        ).encode("utf-8")
        with _RunningServer(engine, max_pending=2) as running:
            conn = http.client.HTTPConnection("127.0.0.1", running.port, timeout=5)
            conn.request(
                "POST",
                "/v1/decide",
                body=payload,
                headers={"Content-Type": "application/json"},
            )
            assert engine.started.wait(timeout=2)
            conn.close()
            assert engine.cancel_seen.wait(timeout=2), "watcher signals a running inference"

            # The cancelled call raised out of the engine and released the slot;
            # the next caller is served immediately without waiting for it.
            status, body = running.request(
                "POST",
                "/v1/decide",
                body=payload,
                headers={"Content-Type": "application/json"},
            )
            assert status == 200 and body["action"] == "label"
            assert engine.calls == 2
            status, health = running.request("GET", "/health")
            assert status == 200
            assert health["inference"]["cancelled_running"] == 1
            assert health["inference"]["max_pending"] == 2


class TestInferenceGate:
    def test_disconnected_waiter_is_removed_before_slot_release(self) -> None:
        gate = InferenceGate(max_pending=2)
        gate.acquire(None)
        server_sock, client_sock = socket.socketpair()
        errors: list[BaseException] = []

        def wait_for_slot() -> None:
            try:
                gate.acquire(server_sock)
            except BaseException as exc:
                errors.append(exc)

        waiter = threading.Thread(target=wait_for_slot)
        waiter.start()
        time.sleep(0.1)
        client_sock.close()
        waiter.join(timeout=2)
        try:
            assert not waiter.is_alive()
            assert len(errors) == 1 and isinstance(errors[0], InferenceWaitCancelledError)
        finally:
            gate.release()
            server_sock.close()

    def test_pending_capacity_is_bounded_and_recovers_after_release(self) -> None:
        gate = InferenceGate(max_pending=1)
        gate.acquire(None)
        acquired = threading.Event()
        errors: list[BaseException] = []

        def waiter() -> None:
            try:
                gate.acquire(None)
                acquired.set()
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)
            finally:
                gate.release()

        thread = threading.Thread(target=waiter)
        thread.start()
        time.sleep(0.1)
        with pytest.raises(InferenceQueueFullError):
            gate.acquire(None)
        gate.release()
        thread.join(timeout=2)
        assert acquired.is_set()
        assert not errors

    def test_decoder_layer_hooks_abort_forward_and_remove_cleanly(self) -> None:
        class _Handle:
            def __init__(self, hooks, hook) -> None:
                self._hooks = hooks
                self._hook = hook

            def remove(self) -> None:
                self._hooks.remove(self._hook)

        class _DecoderLayer:
            def __init__(self) -> None:
                self.hooks: list[Any] = []

            def register_forward_pre_hook(self, hook: Any) -> _Handle:
                self.hooks.append(hook)
                return _Handle(self.hooks, hook)

            def forward(self) -> None:
                for hook in list(self.hooks):
                    hook(self, ())

        _DecoderLayer.__name__ = "Qwen3_5DecoderLayer"

        class _Model:
            def __init__(self) -> None:
                self.layer = _DecoderLayer()
                self.other = object()

            def modules(self):
                return [self, self.layer, self.other]

        engine = object.__new__(ValenDecisionEngine)
        engine.model = _Model()
        cancel_event = threading.Event()
        handles = engine._register_cancellation_hooks(cancel_event)
        assert len(handles) == 1
        engine.model.layer.forward()
        cancel_event.set()
        with pytest.raises(InferenceCancelledError):
            engine.model.layer.forward()
        for handle in handles:
            handle.remove()
        assert engine.model.layer.hooks == []
        engine.model.layer.forward()
