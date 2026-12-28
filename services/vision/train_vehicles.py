"""Fine-tune one detector for cars, motorcycles, buses and trucks.

Merges any number of YOLO-format datasets (for example Roboflow exports) into a
single four-class dataset, matching classes by name, then trains from yolov8n.

    python train_vehicles.py --dataset path/to/cars --dataset path/to/motorcycles
"""
from __future__ import annotations

import argparse
import ast
import shutil
from collections import Counter
from pathlib import Path

MODEL_DIR = Path.home() / ".cache" / "smartpark"  # weights stay outside the source tree
SERVICE_ROOT = Path(__file__).resolve().parent
CLASSES = ("car", "motorcycle", "bus", "truck")
ALIASES = {"motor": "motorcycle", "motorbike": "motorcycle"}
SPLITS = {"train": "train", "valid": "val", "val": "val", "test": "test"}
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".bmp", ".webp"}


def read_class_names(data_yaml: Path) -> list[str]:
    text = data_yaml.read_text(encoding="utf-8")
    try:
        import yaml
        names = yaml.safe_load(text)["names"]
    except ImportError:
        line = next(line for line in text.splitlines() if line.startswith("names:"))
        names = ast.literal_eval(line.split(":", 1)[1].strip())
    if isinstance(names, dict):
        names = [names[index] for index in sorted(names)]
    return [str(name) for name in names]


def merge_datasets(sources: list[Path], output: Path) -> dict[str, Counter]:
    """Copy the sources into `output` and return labeled-object counts per split."""
    if output.exists():
        shutil.rmtree(output)
    counts: dict[str, Counter] = {"train": Counter(), "val": Counter(), "test": Counter()}
    for number, source in enumerate(sources):
        data_yaml = source / "data.yaml"
        if not data_yaml.is_file():
            raise SystemExit(f"{source} has no data.yaml; unzip a YOLO-format export there first.")
        remap = {}
        for index, name in enumerate(read_class_names(data_yaml)):
            canonical = ALIASES.get(name.lower(), name.lower())
            if canonical in CLASSES:
                remap[index] = CLASSES.index(canonical)
        if not remap:
            raise SystemExit(f"{source} has no class named {', '.join(CLASSES)} (or motor/motorbike).")
        for folder, split in SPLITS.items():
            images = source / folder / "images"
            if not images.is_dir():
                continue
            for image in sorted(images.iterdir()):
                if image.suffix.lower() not in IMAGE_SUFFIXES:
                    continue
                label = source / folder / "labels" / f"{image.stem}.txt"
                lines = []
                for line in label.read_text(encoding="utf-8").splitlines() if label.is_file() else []:
                    parts = line.split()
                    if parts and int(parts[0]) in remap:
                        class_id = remap[int(parts[0])]
                        lines.append(" ".join([str(class_id), *parts[1:]]))
                        counts[split][CLASSES[class_id]] += 1
                stem = f"d{number}_{image.stem}"
                for target in (output / split / "images", output / split / "labels"):
                    target.mkdir(parents=True, exist_ok=True)
                shutil.copy2(image, output / split / "images" / f"{stem}{image.suffix.lower()}")
                (output / split / "labels" / f"{stem}.txt").write_text("\n".join(lines), encoding="utf-8")
    if not (output / "val" / "images").is_dir():
        raise SystemExit("No validation images found; at least one dataset needs a valid/ or val/ folder.")
    names = ", ".join(CLASSES)
    test_line = "test: test/images\n" if (output / "test").is_dir() else ""
    (output / "data.yaml").write_text(
        f"path: {output.resolve().as_posix()}\ntrain: train/images\nval: val/images\n{test_line}"
        f"nc: {len(CLASSES)}\nnames: [{names}]\n", encoding="utf-8")
    return counts


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dataset", action="append", required=True, type=Path,
                        help="Folder with data.yaml and train/ valid/ test/ subfolders. Repeat for more datasets.")
    parser.add_argument("--work", type=Path, default=SERVICE_ROOT / "training-data" / "vehicles")
    parser.add_argument("--base", default=str(MODEL_DIR / "yolov8n.pt"))
    parser.add_argument("--epochs", type=int, default=100)
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--batch", type=int, default=8)
    parser.add_argument("--device", default=None, help="0 for the first NVIDIA GPU, or cpu. Default: automatic.")
    parser.add_argument("--allow-missing", action="store_true",
                        help="Train even if some vehicle type has no labeled examples.")
    parser.add_argument("--prepare-only", action="store_true", help="Merge the datasets and stop.")
    args = parser.parse_args()

    dataset = args.work.resolve() / "dataset"
    counts = merge_datasets(args.dataset, dataset)
    for split, split_counts in counts.items():
        print(f"{split:5} " + "  ".join(f"{name}={split_counts[name]}" for name in CLASSES))
    missing = [name for name in CLASSES if not counts["train"][name]]
    if missing and not args.allow_missing:
        raise SystemExit(f"No training examples for: {', '.join(missing)}. A model trained like this would stop "
                         "detecting them. Add a dataset that has them, or pass --allow-missing.")
    if args.prepare_only:
        return

    from ultralytics import YOLO
    model = YOLO(args.base)
    options = {"data": str(dataset / "data.yaml"), "epochs": args.epochs, "imgsz": args.imgsz,
               "batch": args.batch, "workers": 0, "patience": 30,
               "project": str(args.work.resolve()), "name": "run", "exist_ok": True}
    if args.device is not None:
        options["device"] = args.device
    model.train(**options)
    best = Path(model.trainer.best)
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    target = MODEL_DIR / "vehicles.pt"
    shutil.copy2(best, target)
    print(f"\nTrained model saved to {target}\nSet VISION_MODEL_PATH={target.as_posix()} and restart the vision service.")


if __name__ == "__main__":
    main()
