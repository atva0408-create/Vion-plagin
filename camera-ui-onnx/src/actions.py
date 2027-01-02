"""What a person does (fights, climbs, smokes, eats or drinks, waves) from eight pictures of them over two seconds.

The server takes the pictures itself (server/src/camera/decoder/action-clips.ts): a square place around the person, three
of their heights a side, the same in all eight, a quarter of a second apart; they come one under the other in one frame,
with where the person is in them. The model answers with a probability for each of AVA's 80 actions, the server decides
from them what is told (action-watch.ts).

The model is OpenMMLab's SlowOnly R50 8x8 trained on AVA-Kinetics (MMAction2, Apache-2.0) as one graph with two inputs,
its normalization folded in: `clip` [1, 3, 8, 256, 256] raw RGB 0-255, `box` [1, 4] left, top, right, bottom in shares of
the picture (deploy/models-mirror/export-actions.py of the server's repository makes the files of the mirror).

Kept identical in camera-ui-onnx and camera-ui-openvino (the legacy plugins copy it).
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from typing import Any

import numpy as np
from camera_ui_ml.detectors.base import BaseDetector

ACTION_MODEL = "slowonly-ava-256"
FRAMES = 8
SIZE = 256
# between two pictures, ms: eight of them are the 2.1 seconds the model was trained on
STEP_MS = 267
# the side of the place looked at, in heights of the person: a tighter one lost what the hands hold, a wider one the person
REACH = 3
# what the server asks for, by the numbers of AVA's actions. Only what was measured to hold on a camera
# (docs/analytics-actions.md of the server's repository): a phone, a computer and a hug are among AVA's 80 and did not
ACTIONS: dict[str, tuple[int, ...]] = {
    "fight": (64,),
    "climb": (20,),
    "smoke": (54,),
    "meal": (27, 29),
    "wave": (69,),
}


def clip_spec() -> dict[str, Any]:
    """What the sensor tells the server of the pictures to send (`modelSpec.clip`)."""
    return {"frames": FRAMES, "stepMs": STEP_MS, "size": SIZE, "reach": REACH, "actions": list(ACTIONS)}


def clip_input(frame: Mapping[str, Any]) -> tuple[np.ndarray[Any, Any], np.ndarray[Any, Any]] | None:
    """The two inputs of the model from the frame of the server; None when it is not what the sensor asked for."""
    clip = frame.get("clip") or {}
    if (clip.get("frames"), frame["width"], frame["height"], frame["format"]) != (
        FRAMES,
        SIZE,
        SIZE * FRAMES,
        "rgb",
    ):
        return None
    data = np.frombuffer(frame["data"], dtype=np.uint8)
    if data.size != FRAMES * SIZE * SIZE * 3:
        return None
    box = clip.get("box") or {}
    left, top = float(box.get("x", 0.0)), float(box.get("y", 0.0))
    right, bottom = left + float(box.get("width", 0.0)), top + float(box.get("height", 0.0))
    place = np.clip(np.array([[left, top, right, bottom]], dtype=np.float32), 0.0, 1.0)
    if place[0, 2] <= place[0, 0] or place[0, 3] <= place[0, 1]:
        return None
    pictures = data.reshape(FRAMES, SIZE, SIZE, 3).transpose(3, 0, 1, 2)[None].astype(np.float32)
    return np.ascontiguousarray(pictures), place


def named(probabilities: np.ndarray[Any, Any]) -> dict[str, float]:
    """The probability of each action the server knows: the surest of AVA's it is made of."""
    row = np.asarray(probabilities, dtype=np.float32).reshape(-1)
    return {key: round(float(max(row[number] for number in numbers)), 4) for key, numbers in ACTIONS.items()}


class ActionRecognizer(BaseDetector):
    """The actions of the person of a look; loaded when the first person of a camera with an action on is seen."""

    name = "action model"

    async def recognize(self, frame: Mapping[str, Any]) -> dict[str, float] | None:
        if not self._ready():
            return None
        assert self.backend is not None
        inputs = await asyncio.to_thread(clip_input, frame)
        if inputs is None:
            return None
        outputs = await self.backend.infer(list(inputs))
        return named(outputs[0])
