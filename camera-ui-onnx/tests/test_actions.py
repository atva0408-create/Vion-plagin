"""What a person does (src/actions.py): the pictures of the server as the model's inputs, its answer by the server's
names, what the attribute sensor says and answers while the model is absent, loaded and failing — in both plugins; and,
when the model file is given (ACTION_MODEL_FILE), that it loads and takes the two inputs in this order.

    ACTION_MODEL_FILE=/path/slowonly-ava-256.onnx python3 -m pytest camera-ui-onnx/tests/test_actions.py
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "packages" / "camera_ui_ml"), str(ROOT / "camera-ui-onnx" / "src")]

import actions  # noqa: E402

BOX = {"x": 0.25, "y": 0.3, "width": 0.5, "height": 0.4}


def look(box: dict[str, float] | None = BOX, **other: Any) -> dict[str, Any]:
    """Eight pictures one under the other, each of its own grey: the third has its first pixel red."""
    pictures = np.zeros((8, 256, 256, 3), dtype=np.uint8)
    for i in range(8):
        pictures[i] = i * 10
    pictures[2, 0, 0] = (255, 1, 2)
    frame = {
        "id": "0",
        "data": pictures.tobytes(),
        "width": 256,
        "height": 2048,
        "format": "rgb",
        "label": "person",
    }
    return {**frame, "clip": {"frames": 8, "box": box}, **other}


def test_the_pictures_become_the_two_inputs():
    clip, place = actions.clip_input(look())
    assert clip.shape == (1, 3, 8, 256, 256) and clip.dtype == np.float32
    # raw 0-255, the pictures in their order, the colours apart
    assert [float(clip[0, 0, t, 5, 5]) for t in range(8)] == [0, 10, 20, 30, 40, 50, 60, 70]
    assert clip[0, :, 2, 0, 0].tolist() == [255, 1, 2]
    assert place.tolist() == [[0.25, pytest.approx(0.3), 0.75, pytest.approx(0.7)]]


def test_a_person_at_the_edge_stays_in_the_picture():
    _, place = actions.clip_input(look({"x": -0.1, "y": 0.5, "width": 0.4, "height": 0.8}))
    assert place[0].tolist() == [0.0, 0.5, pytest.approx(0.3), 1.0]


@pytest.mark.parametrize(
    "frame",
    [
        look(width=128),
        look(height=256),
        look(format="nv12"),
        look(data=b"123"),
        look(None),
        look({"x": 1.2, "y": 0.0, "width": 0.3, "height": 0.5}),
        {**look(), "clip": {"frames": 4, "box": BOX}},
    ],
)
def test_what_was_not_asked_for_is_refused(frame: dict[str, Any]):
    assert actions.clip_input(frame) is None


def test_the_answer_is_by_the_names_of_the_server():
    probabilities = np.zeros((1, 81), dtype=np.float32)
    probabilities[0, 64], probabilities[0, 27], probabilities[0, 29], probabilities[0, 57] = (
        0.61234,
        0.2,
        0.7,
        0.9,
    )
    told = actions.named(probabilities)
    # eating or drinking is the surer of the two; what is not offered (a phone, 57) is not told
    assert told == {
        "fight": pytest.approx(0.6123),
        "climb": 0,
        "smoke": 0,
        "meal": pytest.approx(0.7),
        "wave": 0,
    }
    json.dumps(told)


class Backend:
    device = "CPU"
    precision = None
    runtime = "onnxruntime"
    fail = False

    def __init__(self) -> None:
        self.inputs: list[Any] = []

    async def infer(self, inputs: list[Any]) -> list[Any]:
        if self.fail:
            raise RuntimeError("no memory")
        self.inputs = inputs
        answer = np.zeros((1, 81), dtype=np.float32)
        answer[0, 54] = 0.8
        return [answer]

    def close(self) -> None:
        pass


class Log:
    def __init__(self) -> None:
        self.errors: list[str] = []

    def log(self, *_: object) -> None:
        pass

    success = warn = debug = log

    def error(self, text: str) -> None:
        self.errors.append(text)


class Plugin:
    def __init__(self) -> None:
        self.pose_estimators: dict[str, Any] = {}
        self.action_recognizers: dict[str, Any] = {}
        self.prepared = 0
        self.failures: list[str] = []
        self.state = {"loadState": "pending"}

    def load_state(self, runtime: dict[str, Any], *names: str) -> dict[str, Any]:
        return dict(runtime) if runtime.get("models") else {**runtime, "loadModel": names[0], **self.state}

    def prepare_action_recognizer(self) -> None:
        self.prepared += 1

    def actions_failed(self, error: BaseException) -> None:
        self.failures.append(str(error))
        self.action_recognizers.clear()


@pytest.fixture(params=["onnx", "openvino"])
def sensor(request, monkeypatch):
    source = str(ROOT / f"camera-ui-{request.param}" / "src")
    monkeypatch.syspath_prepend(source)
    names = (
        "actions",
        "pose",
        "trained",
        "checked_download",
        "defaults",
        "sensors",
        "sensors.attribute_sensor",
    )
    for name in names:
        monkeypatch.delitem(sys.modules, name, raising=False)
    module = importlib.import_module("sensors.attribute_sensor")
    assert str(ROOT / f"camera-ui-{request.param}") in str(module.__file__)
    made = module.ViONAttributeSensor.__new__(module.ViONAttributeSensor)
    made._camera = type("Camera", (), {"id": "c1"})()
    made._plugin = Plugin()
    made._logger = Log()
    made._labels = []
    made._failed = set()
    yield made, module
    for name in names:
        sys.modules.pop(name, None)


def loaded(module: Any) -> tuple[Any, Backend]:
    recognizer = sys.modules["actions"].ActionRecognizer(None, Log())
    backend = Backend()
    recognizer.backend, recognizer.initialized, recognizer.model_name = backend, True, module.ACTION_MODEL
    return recognizer, backend


def test_the_sensor_says_what_pictures_it_takes(sensor):
    made, module = sensor
    spec = made.modelSpec
    # nothing triggers the sensor by itself: an action is asked for by the server
    assert spec["triggerLabels"] == []
    assert spec["clip"] == {
        "frames": 8,
        "stepMs": 267,
        "size": 256,
        "reach": 3,
        "actions": ["fight", "climb", "smoke", "meal", "wave"],
        "loadModel": "slowonly-ava-256",
        "loadState": "pending",
    }
    made._plugin.state = {"loadState": "failed", "loadError": "no such file"}
    assert made.modelSpec["clip"]["loadError"] == "no such file"
    made._plugin.action_recognizers[module.ACTION_MODEL], _ = loaded(module)
    spec = made.modelSpec
    assert "loadState" not in spec["clip"]
    assert spec["models"] == [{"name": "slowonly-ava-256", "role": "actions", "device": "CPU"}]


def test_an_answer_has_the_actions_once_the_model_is_there(sensor):
    made, module = sensor
    waiting = asyncio.run(made.detectClassifications([look()]))
    assert waiting == [{"detected": False, "detections": []}]
    assert made._plugin.prepared == 1
    recognizer, backend = loaded(module)
    made._plugin.action_recognizers[module.ACTION_MODEL] = recognizer
    answer = asyncio.run(made.detectClassifications([look()]))[0]
    assert answer["detections"] == [] and answer["actions"]["smoke"] == pytest.approx(0.8)
    assert [part.shape for part in backend.inputs] == [(1, 3, 8, 256, 256), (1, 4)]
    # a picture of another kind is no look: no actions, nothing fails
    assert "actions" not in asyncio.run(made.detectClassifications([look(width=100)]))[0]
    assert made._plugin.failures == []


def test_a_failing_model_goes_and_is_said_once(sensor):
    made, module = sensor
    for _ in range(2):
        recognizer, backend = loaded(module)
        backend.fail = True
        made._plugin.action_recognizers[module.ACTION_MODEL] = recognizer
        assert asyncio.run(made.detectClassifications([look()])) == [{"detected": False, "detections": []}]
    assert made._plugin.failures == ["no memory", "no memory"]
    assert len(made._logger.errors) == 1


def test_the_plugins_say_they_tell_actions():
    for name in ("onnx", "openvino", "onnx-legacy", "openvino-legacy"):
        package = json.loads((ROOT / f"camera-ui-{name}" / "package.json").read_text(encoding="utf-8"))
        # the server turns the modules on for an engine with this word (analyticsRegistry.ts)
        assert "vion-actions" in package["keywords"], name


def test_the_two_plugins_have_the_same_files():
    for file in ("actions.py", "sensors/attribute_sensor.py"):
        both = [
            (ROOT / f"camera-ui-{name}" / "src" / file).read_text(encoding="utf-8")
            for name in ("onnx", "openvino")
        ]
        assert both[0] == both[1], file


MODEL = os.environ.get("ACTION_MODEL_FILE")


@pytest.mark.skipif(not MODEL, reason="ACTION_MODEL_FILE not given")
def test_the_model_takes_the_inputs_in_this_order():
    import onnxruntime as ort

    session = ort.InferenceSession(MODEL, providers=["CPUExecutionProvider"])
    assert [(i.name, i.shape) for i in session.get_inputs()] == [
        ("clip", [1, 3, 8, 256, 256]),
        ("box", [1, 4]),
    ]
    answer = session.run(None, dict(zip(("clip", "box"), actions.clip_input(look()), strict=True)))[0]
    assert answer.shape == (1, 81) and answer.min() >= 0 and answer.max() <= 1
