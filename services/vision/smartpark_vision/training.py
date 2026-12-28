"""Capture labeled slot crops and train a per-camera availability classifier."""
from __future__ import annotations

import random
import shutil
import threading
import uuid
from pathlib import Path
from typing import Callable

import cv2
import numpy as np

SLOT_STATES = ("available", "occupied")


def crop_slot(frame: np.ndarray, points: list[list[float]]) -> np.ndarray:
    height, width = frame.shape[:2]
    polygon_points = np.asarray([
        [min(width - 1, max(0, round(float(x) * (width - 1)))),
         min(height - 1, max(0, round(float(y) * (height - 1))))]
        for x, y in points
    ], dtype=np.int32)
    if len(polygon_points) < 3:
        raise ValueError("A slot sample needs at least three mapped region points.")
    left, top = polygon_points.min(axis=0)
    right, bottom = polygon_points.max(axis=0)
    if right - left < 4 or bottom - top < 4:
        raise ValueError("The mapped slot region is too small to train on.")
    crop = frame[top:bottom + 1, left:right + 1].copy()
    mask = np.zeros(crop.shape[:2], dtype=np.uint8)
    local_points = polygon_points - np.array([left, top], dtype=np.int32)
    cv2.fillPoly(mask, [local_points], 255)
    crop[mask == 0] = 0
    return crop


class CameraTrainingManager:
    def __init__(self, root: Path, on_model_trained: Callable[[str, Path], None], minimum_per_state: int = 10):
        self.root = root
        self.on_model_trained = on_model_trained
        self.minimum_per_state = max(2, minimum_per_state)
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, object]] = {}

    def _camera_root(self, camera_id: str) -> Path:
        return self.root / camera_id

    def _samples(self, camera_id: str, state: str) -> list[Path]:
        files = []
        camera_root = self._camera_root(camera_id)
        if not camera_root.exists():
            return files
        for slot_root in camera_root.iterdir():
            state_root = slot_root / state
            if state_root.is_dir():
                files.extend(state_root.glob("*.jpg"))
        return sorted(files)

    def status(self, camera_id: str) -> dict[str, object]:
        counts = {state: len(self._samples(camera_id, state)) for state in SLOT_STATES}
        model_path = self._camera_root(camera_id) / "model" / "best.pt"
        with self._lock:
            job = dict(self._jobs.get(camera_id, {})) or None
        return {
            "counts": counts,
            "minimumPerState": self.minimum_per_state,
            "canTrain": all(count >= self.minimum_per_state for count in counts.values()),
            "trained": model_path.is_file(),
            "job": job,
        }

    def save_example(self, camera_id: str, slot_id: str, state: str, frame: np.ndarray,
                     points: list[list[float]]) -> dict[str, object]:
        if state not in SLOT_STATES:
            raise ValueError("Training label must be available or occupied.")
        crop = crop_slot(frame, points)
        output = self._camera_root(camera_id) / slot_id / state
        output.mkdir(parents=True, exist_ok=True)
        filename = f"{uuid.uuid4().hex}.jpg"
        if not cv2.imwrite(str(output / filename), crop, [int(cv2.IMWRITE_JPEG_QUALITY), 92]):
            raise RuntimeError("Could not save the labeled camera example.")
        return self.status(camera_id)

    def start_training(self, camera_id: str) -> dict[str, object]:
        state = self.status(camera_id)
        if not state["canTrain"]:
            raise ValueError(f"Capture at least {self.minimum_per_state} examples for both available and occupied slots before training.")
        with self._lock:
            existing = self._jobs.get(camera_id)
            if existing and existing["status"] in {"queued", "running"}:
                return dict(existing)
            job = {"id": uuid.uuid4().hex, "status": "queued", "progress": 0, "message": "Preparing labeled slot examples."}
            self._jobs[camera_id] = job
        threading.Thread(target=self._train, args=(camera_id, job["id"]), name=f"slot-train-{camera_id[:8]}", daemon=True).start()
        return dict(job)

    def _set_job(self, camera_id: str, job_id: str, **updates: object) -> None:
        with self._lock:
            job = self._jobs.get(camera_id)
            if job and job["id"] == job_id:
                job.update(updates)

    def _prepare_dataset(self, camera_id: str, destination: Path) -> None:
        rng = random.Random(camera_id)
        for state in SLOT_STATES:
            samples = self._samples(camera_id, state)
            rng.shuffle(samples)
            validation_count = max(1, round(len(samples) * 0.2))
            validation = samples[:validation_count]
            training = samples[validation_count:]
            for split, selected in (("train", training), ("val", validation)):
                folder = destination / split / state
                folder.mkdir(parents=True, exist_ok=True)
                for image in selected:
                    shutil.copy2(image, folder / image.name)

    def _train(self, camera_id: str, job_id: str) -> None:
        dataset = self._camera_root(camera_id) / ".dataset"
        model_dir = self._camera_root(camera_id) / "model"
        try:
            from ultralytics import YOLO

            self._set_job(camera_id, job_id, status="running", progress=2, message="Preparing the per-camera training set.")
            shutil.rmtree(dataset, ignore_errors=True)
            self._prepare_dataset(camera_id, dataset)
            model = YOLO("yolov8n-cls.pt")
            model.add_callback("on_train_epoch_end", lambda trainer: self._set_job(
                camera_id, job_id,
                progress=min(95, 10 + int(80 * (trainer.epoch + 1) / max(1, trainer.epochs))),
                message=f"Training epoch {trainer.epoch + 1} of {trainer.epochs}.",
            ))
            model.train(
                data=str(dataset),
                epochs=20,
                imgsz=224,
                batch=16,
                workers=0,
                patience=5,
                project=str(model_dir),
                name="run",
                exist_ok=True,
                verbose=False,
            )
            trainer = model.trainer
            best = Path(getattr(trainer, "best", Path(trainer.save_dir) / "weights" / "best.pt"))
            if not best.is_file():
                raise RuntimeError("Training finished without producing classifier weights.")
            model_dir.mkdir(parents=True, exist_ok=True)
            stable_model = model_dir / "best.pt"
            shutil.copy2(best, stable_model)
            self.on_model_trained(camera_id, stable_model)
            self._set_job(camera_id, job_id, status="completed", progress=100, message="Camera-specific slot classifier is ready.")
        except Exception as exc:
            self._set_job(camera_id, job_id, status="failed", message=str(exc)[:500])
        finally:
            shutil.rmtree(dataset, ignore_errors=True)
