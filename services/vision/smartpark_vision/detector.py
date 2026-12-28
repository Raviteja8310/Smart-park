"""YOLO vehicle detection mapped onto operator-configured parking-space polygons."""
from __future__ import annotations

import threading
from pathlib import Path
from typing import Any

import cv2
import numpy as np


class YoloVehicleDetector:
    """Loads the YOLO models and serializes inference shared by camera workers.

    The main model covers cars, motorcycles, buses and trucks. An optional second
    model trained on parked motorcycles (UPJ dataset) adds the ones it misses.
    Boxes are reported with COCO class IDs: car=2, motorcycle=3, bus=5, truck=7.
    """

    VEHICLE_CLASS_IDS = {2, 3, 5, 7}
    VEHICLE_LABELS = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}
    CLASS_NAME_TO_ID = {"car": 2, "motorcycle": 3, "motorbike": 3, "motor": 3, "bus": 5, "truck": 7}
    MOTORCYCLE_IMAGE_SIZE = 1024  # the resolution the UPJ model was trained at

    def __init__(self, model_path: str, classifier_root: Path | None = None, model_classes: set[int] | None = None,
                 motorcycle_model_path: str | None = None):
        self.model_path = model_path
        self.motorcycle_model_path = motorcycle_model_path
        self._motorcycle_model: Any | None = None
        self.classifier_root = classifier_root
        self.model_classes = model_classes if model_classes is not None else ({0} if "upj" in Path(model_path).stem.lower() else None)
        self._model: Any | None = None
        self._slot_classifiers: dict[str, Any] = {}
        self._model_lock = threading.Lock()
        self._inference_lock = threading.Lock()

    def _get_model(self):
        with self._model_lock:
            if self._model is not None:
                return self._model
            try:
                from ultralytics import YOLO
            except ImportError as exc:
                raise RuntimeError(
                    "YOLO support is not installed. Run `pip install -r requirements-yolo.txt` "
                    "inside services/vision, then restart the vision service."
                ) from exc
            try:
                self._model = YOLO(self.model_path)
            except Exception as exc:
                raise RuntimeError(f"Unable to load YOLO model '{self.model_path}': {exc}") from exc
            return self._model

    def _get_motorcycle_model(self):
        if not self.motorcycle_model_path:
            return None
        with self._model_lock:
            if self._motorcycle_model is None:
                try:
                    from ultralytics import YOLO
                    self._motorcycle_model = YOLO(self.motorcycle_model_path)
                except Exception as exc:
                    raise RuntimeError(f"Unable to load motorcycle model '{self.motorcycle_model_path}': {exc}") from exc
            return self._motorcycle_model

    def _class_map(self, model: Any, fallback: set[int] | None) -> dict[int, int]:
        """Map a model's own class IDs to COCO vehicle IDs, by class name when it has names."""
        names = getattr(model, "names", None)
        if isinstance(names, dict):
            return {int(index): self.CLASS_NAME_TO_ID[str(name).lower()]
                    for index, name in names.items() if str(name).lower() in self.CLASS_NAME_TO_ID}
        if fallback is not None:
            return {index: 3 for index in fallback}
        return {index: index for index in self.VEHICLE_CLASS_IDS}

    @staticmethod
    def _predict_boxes(model: Any, frame: np.ndarray, confidence: float, image_size: int,
                       class_map: dict[int, int]) -> list[tuple[tuple[int, int, int, int], float, int]]:
        result = model.predict(source=frame, conf=confidence, imgsz=image_size, verbose=False,
                               classes=sorted(class_map))[0]
        boxes = []
        for detected_box in result.boxes if result.boxes is not None else []:
            class_id = class_map.get(int(detected_box.cls[0].item()))
            if class_id is None:
                continue
            x1, y1, x2, y2 = (int(round(float(v))) for v in detected_box.xyxy[0].tolist())
            boxes.append(((x1, y1, x2, y2), float(detected_box.conf[0].item()), class_id))
        return boxes

    @staticmethod
    def _iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
        width = max(0, min(a[2], b[2]) - max(a[0], b[0]))
        height = max(0, min(a[3], b[3]) - max(a[1], b[1]))
        shared = width * height
        union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - shared
        return shared / union if union > 0 else 0.0

    def _merge_boxes(self, boxes, extra):
        """Add the motorcycle model's boxes that the main model did not already find."""
        merged = list(boxes)
        for box, confidence, class_id in extra:
            match = next((i for i, item in enumerate(merged) if self._iou(item[0], box) >= 0.5), None)
            if match is None:
                merged.append((box, confidence, class_id))
            elif merged[match][2] == class_id and confidence > merged[match][1]:
                merged[match] = (box, confidence, class_id)
        return merged

    def load_slot_classifier(self, camera_id: str, model_path: Path) -> None:
        try:
            from ultralytics import YOLO
            classifier = YOLO(str(model_path))
        except Exception as exc:
            raise RuntimeError(f"Unable to load the trained slot classifier: {exc}") from exc
        with self._model_lock:
            self._slot_classifiers[camera_id] = classifier

    def _get_slot_classifier(self, camera_id: str):
        with self._model_lock:
            classifier = self._slot_classifiers.get(camera_id)
            if classifier is not None:
                return classifier
            model_path = self.classifier_root / camera_id / "model" / "best.pt" if self.classifier_root else None
            if not model_path or not model_path.is_file():
                return None
            try:
                from ultralytics import YOLO
                classifier = YOLO(str(model_path))
            except Exception as exc:
                raise RuntimeError(f"Unable to load trained slot classifier for camera {camera_id}: {exc}") from exc
            self._slot_classifiers[camera_id] = classifier
            return classifier

    @staticmethod
    def _polygon_pixels(points: list[list[float]], width: int, height: int) -> np.ndarray:
        coords = []
        for point in points:
            coords.append([
                min(width - 1, max(0, round(float(point[0]) * (width - 1)))),
                min(height - 1, max(0, round(float(point[1]) * (height - 1))))
            ])
        return np.asarray(coords, dtype=np.int32).reshape((-1, 1, 2))

    @staticmethod
    def _upj_rows(camera: dict[str, Any], boxes: list[tuple[tuple[int, int, int, int], float, int]] | None = None) -> list[dict[str, float]]:
        config = camera.get("detectorConfig") or {}
        rows = config.get("rows") or []
        if rows or not boxes:
            return sorted(rows, key=lambda row: float(row.get("yCoordinate", 0)), reverse=True)
        centers = sorted((box[0][1] + box[0][3]) / 2 for box in boxes)
        clusters: list[list[float]] = []
        for center in centers:
            if not clusters or center - (sum(clusters[-1]) / len(clusters[-1])) > max(60, centers[-1] * 0.12):
                clusters.append([center])
            else:
                clusters[-1].append(center)
        return [{"rowIndex": index, "yCoordinate": sum(cluster) / len(cluster)} for index, cluster in enumerate(sorted(clusters, reverse=True))]

    def _detect_upj_slots(self, boxes: list[tuple[tuple[int, int, int, int], float, int]], frame: np.ndarray, camera: dict[str, Any]):
        config = camera.get("detectorConfig") or {}
        rows = self._upj_rows(camera, boxes)
        if not rows:
            return None
        min_width = float(config.get("minSpaceWidth", 150))
        coefficient = float(config.get("spaceCoefficient", 0.8))
        default_start = float(config.get("rowStartX", 0))
        default_end = float(config.get("rowEndX", frame.shape[1]))
        assigned: dict[int, list[tuple[tuple[int, int, int, int], float, int]]] = {index: [] for index in range(len(rows))}
        for box in boxes:
            (x1, y1, x2, y2), _confidence, _class_id = box
            center_x = (x1 + x2) / 2
            candidates = []
            for index, row in enumerate(rows):
                row_y = float(row.get("yCoordinate", 0))
                start_x = float(row.get("startX", default_start))
                end_x = float(row.get("endX", default_end))
                if y1 <= row_y <= y2 and start_x <= center_x <= end_x:
                    candidates.append((abs(row_y - ((y1 + y2) / 2)), index))
            if candidates:
                assigned[min(candidates)[1]].append(box)
        empty_regions = []
        occupied_regions = []
        for index, row in enumerate(rows):
            start_x = float(row.get("startX", default_start))
            end_x = float(row.get("endX", default_end))
            expected = min_width * (coefficient ** index)
            row_boxes = sorted(assigned[index], key=lambda item: item[0][0])
            row_y = float(row.get("yCoordinate", 0))
            heights = [item[0][3] - item[0][1] for item in row_boxes]
            half_height = (sum(heights) / len(heights) / 2) if heights else 50
            y_top, y_bottom = max(0, int(row_y - half_height)), min(frame.shape[0] - 1, int(row_y + half_height))
            for item in row_boxes:
                (x1, _y1, x2, _y2), confidence, _class_id = item
                occupied_regions.append((x1, y_top, x2, y_bottom, confidence))
            starts = [start_x] + [item[0][2] for item in row_boxes]
            ends = [item[0][0] for item in row_boxes] + [end_x]
            for slot_index, (gap_start, gap_end) in enumerate(zip(starts, ends)):
                if gap_end - gap_start >= expected:
                    empty_regions.append((gap_start, y_top, gap_end, y_bottom, 0.9))
        return occupied_regions, empty_regions

    @staticmethod
    def _box_overlaps_polygon(box: tuple[int, int, int, int], polygon: np.ndarray, mask: np.ndarray, polygon_area: int) -> bool:
        x1, y1, x2, y2 = box
        height, width = mask.shape[:2]
        x1 = min(width, max(0, x1)); x2 = min(width, max(0, x2))
        y1 = min(height, max(0, y1)); y2 = min(height, max(0, y2))
        if x2 <= x1 or y2 <= y1 or polygon_area <= 0:
            return False
        box_area = max(1, (x2 - x1) * (y2 - y1))
        overlapping = int(cv2.countNonZero(mask[y1:y2, x1:x2]))
        center = ((x1 + x2) // 2, (y1 + y2) // 2)
        center_inside = cv2.pointPolygonTest(polygon, center, False) >= 0
        # A center-in-region test handles most parked vehicles; the overlap test allows
        # vehicles whose bounding-box center crosses the edge of a bay.
        return center_inside or overlapping / max(1, min(polygon_area, box_area)) >= 0.12

    def detect(self, frame: np.ndarray, camera: dict[str, Any]) -> tuple[dict[str, tuple[str, float | None]], np.ndarray]:
        height, width = frame.shape[:2]
        region_data = camera.get("regions") or []
        polygons: dict[str, np.ndarray] = {}
        masks: dict[str, np.ndarray] = {}
        polygon_areas: dict[str, int] = {}
        for region in region_data:
            points = region.get("points") or []
            if len(points) < 3:
                continue
            polygon = self._polygon_pixels(points, width, height)
            mask = np.zeros((height, width), dtype=np.uint8)
            cv2.fillPoly(mask, [polygon], 255)
            polygons[str(region["slotId"])] = polygon
            masks[str(region["slotId"])] = mask
            polygon_areas[str(region["slotId"])] = int(cv2.countNonZero(mask))

        camera_id = str(camera.get("id", ""))
        classifier = self._get_slot_classifier(camera_id) if camera_id else None
        if classifier is not None:
            from .training import crop_slot
            region_by_slot = {str(region["slotId"]): region for region in region_data if len(region.get("points") or []) >= 3}
            slot_ids = list(polygons)
            crops = [crop_slot(frame, region_by_slot[slot_id]["points"]) for slot_id in slot_ids]
            with self._inference_lock:
                results = classifier.predict(source=crops, imgsz=224, verbose=False)
            observations: dict[str, tuple[str, float | None]] = {}
            for slot_id, result in zip(slot_ids, results):
                if result.probs is None:
                    observations[slot_id] = ("unknown", None)
                    continue
                class_id = int(result.probs.top1)
                confidence = float(result.probs.top1conf.item())
                label = classifier.names[class_id]
                state = "empty" if label == "available" else "occupied" if label == "occupied" else "unknown"
                if confidence < 0.55:
                    state = "unknown"
                observations[slot_id] = (state, confidence if state != "unknown" else None)
            return observations, frame.copy()

        model = self._get_model()
        motorcycle_model = self._get_motorcycle_model()
        confidence_threshold = float(camera.get("confidenceThreshold", 0.25))
        with self._inference_lock:
            boxes = self._predict_boxes(model, frame, confidence_threshold, 640,
                                        self._class_map(model, self.model_classes))
            if motorcycle_model is not None:
                extra = self._predict_boxes(motorcycle_model, frame, confidence_threshold,
                                            self.MOTORCYCLE_IMAGE_SIZE, self._class_map(motorcycle_model, {0}))
                boxes = self._merge_boxes(boxes, extra)

        if camera.get("detectorMode") == "upj" and not polygons:
            motorcycles = [item for item in boxes if item[2] == 3]
            upj_regions = self._detect_upj_slots(motorcycles, frame, camera)
            if upj_regions is not None:
                occupied_regions, empty_regions = upj_regions
                annotated = frame.copy()
                for x1, y1, x2, y2, confidence in occupied_regions:
                    cv2.rectangle(annotated, (int(x1), int(y1)), (int(x2), int(y2)), (55, 65, 230), 2)
                    cv2.putText(annotated, f"motorcycle {confidence:.2f}", (int(x1), max(18, int(y1) - 5)), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (55, 65, 230), 1, cv2.LINE_AA)
                for x1, y1, x2, y2, _confidence in empty_regions:
                    cv2.rectangle(annotated, (int(x1), int(y1)), (int(x2), int(y2)), (45, 195, 105), 2)
                    cv2.putText(annotated, "EMPTY", (int(x1), max(18, int(y1) - 5)), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (45, 195, 105), 1, cv2.LINE_AA)
                self._draw_boxes(annotated, [item for item in boxes if item[2] != 3])
                return {}, annotated

        observations: dict[str, tuple[str, float | None]] = {}
        for slot_id, polygon in polygons.items():
            hits = [
                confidence for box, confidence, _class_id in boxes
                if self._box_overlaps_polygon(box, polygon, masks[slot_id], polygon_areas[slot_id])
            ]
            if hits:
                observations[slot_id] = ("occupied", max(hits))
            elif not boxes:
                observations[slot_id] = ("unknown", None)
            else:
                observations[slot_id] = ("empty", 0.90)

        annotated = frame.copy()
        self._draw_boxes(annotated, boxes)
        return observations, annotated

    def _draw_boxes(self, image: np.ndarray, boxes) -> None:
        for (x1, y1, x2, y2), confidence, class_id in boxes:
            label = f"{self.VEHICLE_LABELS.get(class_id, 'vehicle')} {confidence:.2f}"
            cv2.rectangle(image, (x1, y1), (x2, y2), (255, 190, 35), 2)
            cv2.putText(image, label, (x1, max(18, y1 - 5)), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (255, 190, 35), 1, cv2.LINE_AA)
