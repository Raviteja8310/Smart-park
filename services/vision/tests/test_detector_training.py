from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

import numpy as np

from smartpark_vision.detector import YoloVehicleDetector


class TrainedSlotClassifierTests(unittest.TestCase):
    def make_result(self, class_id, confidence):
        return SimpleNamespace(probs=SimpleNamespace(
            top1=class_id,
            top1conf=Mock(item=Mock(return_value=confidence)),
        ))

    def test_camera_classifier_maps_available_and_occupied_labels(self):
        detector = YoloVehicleDetector("unused.pt", classifier_root=Path("unused"))
        classifier = Mock()
        classifier.names = {0: "available", 1: "occupied"}
        classifier.predict.return_value = [self.make_result(0, 0.93), self.make_result(1, 0.88)]
        detector._slot_classifiers["camera-1"] = classifier
        frame = np.zeros((100, 100, 3), dtype=np.uint8)
        camera = {
            "id": "camera-1",
            "regions": [
                {"slotId": "slot-a", "points": [[0.05, 0.05], [0.45, 0.05], [0.45, 0.45], [0.05, 0.45]]},
                {"slotId": "slot-b", "points": [[0.55, 0.55], [0.95, 0.55], [0.95, 0.95], [0.55, 0.95]]},
            ],
        }

        observations, annotated = detector.detect(frame, camera)

        self.assertEqual(observations["slot-a"], ("empty", 0.93))
        self.assertEqual(observations["slot-b"], ("occupied", 0.88))
        self.assertEqual(annotated.shape, frame.shape)

    def test_low_classifier_confidence_reports_unknown(self):
        detector = YoloVehicleDetector("unused.pt", classifier_root=Path("unused"))
        classifier = Mock()
        classifier.names = {0: "available"}
        classifier.predict.return_value = [self.make_result(0, 0.4)]
        detector._slot_classifiers["camera-1"] = classifier
        frame = np.zeros((40, 40, 3), dtype=np.uint8)
        camera = {"id": "camera-1", "regions": [{"slotId": "slot-a", "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]}]}

        observations, _ = detector.detect(frame, camera)

        self.assertEqual(observations["slot-a"], ("unknown", None))

    def test_upj_model_uses_motor_class_and_maps_real_detection(self):
        detector = YoloVehicleDetector("models/upj-parking-best.pt")
        box = SimpleNamespace(
            cls=[Mock(item=Mock(return_value=0))],
            conf=[Mock(item=Mock(return_value=0.91))],
            xyxy=[Mock(tolist=Mock(return_value=[10, 10, 80, 80]))],
        )
        detector._model = Mock()
        detector._model.predict.return_value = [SimpleNamespace(boxes=[box], names={0: "motor"})]
        frame = np.zeros((100, 100, 3), dtype=np.uint8)
        camera = {"id": "camera-1", "regions": [{"slotId": "slot-a", "points": [[0.05, 0.05], [0.85, 0.05], [0.85, 0.85], [0.05, 0.85]]}]}

        observations, _ = detector.detect(frame, camera)

        self.assertEqual(observations["slot-a"], ("occupied", 0.91))
        detector._model.predict.assert_called_once()
        self.assertEqual(detector._model.predict.call_args.kwargs["classes"], [0])

    def test_motorcycle_model_adds_only_missed_vehicles(self):
        def box(class_id, xyxy, confidence):
            return SimpleNamespace(
                cls=[Mock(item=Mock(return_value=class_id))],
                conf=[Mock(item=Mock(return_value=confidence))],
                xyxy=[Mock(tolist=Mock(return_value=xyxy))],
            )
        detector = YoloVehicleDetector("unused.pt", motorcycle_model_path="unused-motor.pt")
        detector._model = Mock(names={0: "person", 2: "car", 3: "motorcycle"})
        detector._model.predict.return_value = [SimpleNamespace(boxes=[box(2, [0, 0, 40, 40], 0.8)])]
        detector._motorcycle_model = Mock(names={0: "motor"})
        detector._motorcycle_model.predict.return_value = [SimpleNamespace(boxes=[
            box(0, [1, 1, 40, 40], 0.9), box(0, [60, 60, 90, 90], 0.7),
        ])]
        square = lambda a, b: [[a, a], [b, a], [b, b], [a, b]]
        camera = {"id": "camera-1", "regions": [
            {"slotId": "car-bay", "points": square(0.0, 0.4)},
            {"slotId": "bike-bay", "points": square(0.6, 0.9)},
        ]}

        observations, _ = detector.detect(np.zeros((100, 100, 3), dtype=np.uint8), camera)

        self.assertEqual(observations["car-bay"], ("occupied", 0.8))
        self.assertEqual(observations["bike-bay"], ("occupied", 0.7))
        self.assertEqual(detector._model.predict.call_args.kwargs["classes"], [2, 3])

    def test_vehicle_model_reports_unknown_when_it_detects_no_vehicles(self):
        detector = YoloVehicleDetector("unused.pt")
        detector._model = Mock()
        detector._model.predict.return_value = [SimpleNamespace(boxes=None)]
        frame = np.zeros((100, 100, 3), dtype=np.uint8)
        camera = {
            "id": "camera-1",
            "regions": [{"slotId": "slot-a", "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]}],
        }

        observations, _ = detector.detect(frame, camera)

        self.assertEqual(observations["slot-a"], ("unknown", None))


if __name__ == "__main__":
    unittest.main()