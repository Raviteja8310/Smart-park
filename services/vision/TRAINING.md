# Vehicle detection and training

## What runs now

| Model | File | Detects |
| --- | --- | --- |
| General (COCO) | `yolov8n.pt` | cars, motorcycles, buses, trucks |
| Parked motorcycles (UPJ) | `upj-parking-best.pt` | motorcycles in dense rows |

Both run on every frame and duplicate boxes are removed. No training is needed for this.
Set `VISION_MOTORCYCLE_MODEL_PATH=` (empty) to run the general model only.

Keep the files in `~/.cache/smartpark/` (on Windows `C:\Users\<you>\.cache\smartpark\`), outside the
project, and copy them to each machine that runs the service. With Docker, set `VISION_MODELS_DIR` to
that folder.

## Training on your own camera

Train only if your camera angle makes the detector miss vehicles.

1. Label frames from your camera (car, motorcycle, bus, truck) and export them in YOLO format.
2. Run, from `services/vision`:

```powershell
.\.venv\Scripts\python.exe train_vehicles.py --dataset C:\data\my-camera --dataset C:\data\upj-motorcycles
```

The script stops if any of the four types has no examples. The UPJ dataset only labels
motorcycles, so it cannot train car detection by itself, and any unlabeled car in its
images counts as background.

The installed PyTorch is CPU-only, so training is slow until a CUDA build is installed.

The result is saved as `~/.cache/smartpark/vehicles.pt`. Point `VISION_MODEL_PATH` at it.

## Credits

The motorcycle model comes from the UPJ Parking Detection project
(MIT License, Copyright (c) 2025 Fikri Armia Fahmi). Its dataset,
[Dataset Parkiran UPJ](https://universe.roboflow.com/fikri-uuphx/dataset-parkiran-upj-ljoum/dataset/3),
is licensed CC BY 4.0.
