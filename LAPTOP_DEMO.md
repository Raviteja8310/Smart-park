# Laptop demo: webcam parking detection and a virtual gate

This guide runs SmartPark's camera detection and gate control with nothing but a laptop
(and optionally a phone). No CCTV camera or physical barrier is needed.

- **Camera:** the laptop webcam watches a small tabletop "parking lot".
- **Gate:** a virtual boom barrier on a web page (laptop tab or phone) opens when an
  attendant scans a valid booking QR code.

Both use the same interfaces a real camera and a real gate controller would, so moving to real
hardware later needs no app changes.

---

## 0. One-time setup

`.env` needs two service tokens. Generate a value with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

```
GATE_DEVICE_SERVICE_TOKEN=<random value>
VISION_API_TOKEN=<another random value>
```

Restart the API after changing `.env`.

For the camera you also need the Python packages (once):

```powershell
pip install -r services/vision/requirements-yolo.txt
```

The vision service uses the small YOLO model file `yolov8n.pt` (about 6 MB). Keep it outside the
project folder (the release audit rejects model files in the source tree) and point `.env` at it:

```
VISION_MODEL_PATH=C:/Users/<you>/.cache/smartpark/yolov8n.pt
```

If the file does not exist yet, download it once from the official Ultralytics release:

```powershell
python -c "from ultralytics import YOLO; YOLO('yolov8n.pt')"
```

then move the downloaded `yolov8n.pt` to that folder.

---

## 1. Virtual gate

### Register the gate (once)

1. Sign in as a facility owner, operator or admin and open **Gate hardware**.
2. Under **Register a controller**, choose the facility, name it (for example
   *Main entrance*), set the provider to `smartpark-virtual-gate`, keep both
   *Supports entry* and *Supports exit* ticked, and click **Register device**.
3. Copy the **Device ID** shown on the new device card.

### Start it

```powershell
npm run gate:virtual -- <device-id>
```

The terminal prints the gate screen address:

- `http://localhost:4100/` on the laptop
- `http://<laptop Wi-Fi IP>:4100/` on a phone on the same Wi-Fi (allow Node.js through
  Windows Firewall if asked)

Within a second the device shows as **online** on the Gate hardware page.

### Use it

1. On the **Gate** page, scan the driver's booking QR code (or paste the token) and click
   **Validate and authorize entry**.
2. The server checks the ticket. If it is valid, it records the entry and sends an *open*
   command to every online gate at that facility.
3. The gate screen lifts the barrier, turns the light green and shows
   "Welcome to SmartPark", the number plate and the parking space. After about 6 seconds it
   closes again.
4. The same happens on **exit**, with "Thank you. Drive safely!".
5. An invalid, expired or already-used ticket is rejected by the server, so no command is
   sent and the barrier stays down (red light).

Every command and its result is listed under **Recent commands** on the Gate hardware page.
The **Status check** and manual open/close buttons there also work with the virtual gate.

Settings (optional, in `.env`):

| Variable | Default | Meaning |
|---|---|---|
| `VIRTUAL_GATE_DEVICE_ID` | — | Device ID, so you can run `npm run gate:virtual` without an argument |
| `VIRTUAL_GATE_PORT` | `4100` | Port of the gate screen |
| `VIRTUAL_GATE_OPEN_SECONDS` | `6` | How long the barrier stays open |
| `VIRTUAL_GATE_API_URL` | `http://127.0.0.1:4000` | SmartPark API address |

The service token never leaves the gate program; the gate screen only receives the barrier
state.

---

## 2. Webcam parking detection

### Build a tabletop lot

Put a sheet of paper on the table and draw two to four parking spaces on it. Point the laptop
webcam at it (an external USB webcam on a stand is easier, but the built-in one works if you
tilt the screen). Good "cars":

- printed photos of real cars, or car pictures on a phone screen (most reliable), or
- toy cars (fun, but detected less reliably).

### Start the vision service

The vision service must run directly on Windows (Docker on Windows cannot use the laptop
webcam):

```powershell
npm run vision:dev
```

It listens on port 8001, and the Vision page's live preview is forwarded there. Port 8001 must
be free: stop any other program using it first (for example another project's backend).
Check with `http://127.0.0.1:8001/health`; it must answer `"service":"smartpark-vision"`.

### Connect the webcam

1. Open **Vision** in SmartPark and choose the facility.
2. Click **Add your first camera** (or the add-camera button), name it, and enter `0` as the
   **Video source**. `0` is the built-in webcam; an external USB webcam is usually `1`.
3. Map each paper space under **Map a parking-space region**. Points run from 0 to 1, where
   (0,0) is the top-left of the camera picture. For two spaces side by side:
   - left space: `[[0.05,0.2],[0.48,0.2],[0.48,0.95],[0.05,0.95]]`
   - right space: `[[0.52,0.2],[0.95,0.2],[0.95,0.95],[0.52,0.95]]`
4. Enable the camera. Within a few seconds the live preview appears with the regions drawn on it.

Put a car in a space and the space turns **occupied** after a few frames; take it away and it
turns **empty**. The dashboard and parking search update from the same data.

### Tips

- The webcam can be used by one program at a time on some laptops. If the Gate page QR
  scanner cannot open the camera while detection is running, disable the vision camera for
  the gate demo, or paste the QR token instead.
- Good, even lighting improves detection. Avoid a bright window behind the "lot".
- If the preview stays offline, check the `npm run vision:dev` terminal and the
  `/health` page at `http://127.0.0.1:8001/health`.

---

## 3. Later: a real mini barrier (optional)

An Arduino/ESP32 board with a small servo motor (about ₹500) can act as a real boom barrier.
It would poll the same `GET /api/gate-hardware/service/commands?deviceId=…` endpoint with the
`Authorization: Bearer <GATE_DEVICE_SERVICE_TOKEN>` header and report results to
`POST /api/gate-hardware/service/commands/<id>/result`, exactly as `scripts/virtual-gate.mjs` does.

## 4. Sign in with Google (optional, free)

The sign-in and create-account pages show a **Sign in with Google** button once a Google client ID is set.
Without it the button stays hidden and everything else works as before.

1. Open <https://console.cloud.google.com/> and create (or pick) a project.
2. **APIs & Services → OAuth consent screen**: choose **External**, fill in the app name (SmartPark) and your
   email, and save. While it is in "Testing", add the Google accounts that may sign in under **Test users**.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID → Web application**.
4. Under **Authorized JavaScript origins** add `http://localhost` and `http://localhost:3000`
   (later, also your HTTPS website address). No redirect URI and no client secret are needed.
5. Copy the **Client ID** (it ends in `.apps.googleusercontent.com`) into `.env`:
   ```
   GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
   ```
6. Restart `npm run dev` and open **http://localhost:3000** (not `127.0.0.1` — Google only accepts `localhost`
   for testing).

What happens on sign-in:
- A new email gets a driver account straight away (Google has already verified the email, so no code is needed).
- An existing account signs in; one still waiting for its email code is verified.
- Suspended or deleted accounts are refused.

Phones on your Wi-Fi (`http://192.168.x.x:3000`) can't use Google sign-in: Google requires HTTPS for any address
other than `localhost`. It works on phones once the site is deployed with HTTPS. Email + password and the
six-box email codes work everywhere.
