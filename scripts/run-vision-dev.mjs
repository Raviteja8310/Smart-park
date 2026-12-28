import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const visionRoot = resolve(projectRoot, 'services', 'vision');
const venvPython = resolve(visionRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const python = existsSync(venvPython) ? venvPython : (process.platform === 'win32' ? 'python' : 'python3');
const port = process.env.VISION_PORT || '8001';

if (!existsSync(venvPython)) {
  console.warn('Vision .venv not found; using system Python. Install services/vision/requirements.txt for plate recognition.');
}

const server = spawn(python, ['-m', 'uvicorn', 'smartpark_vision.main:app', '--host', '127.0.0.1', '--port', port], {
  cwd: visionRoot,
  env: { ...process.env, PYTHONPATH: visionRoot },
  stdio: 'inherit'
});

server.on('error', (error) => {
  console.error(`Could not start the vision service: ${error.message}`);
  process.exitCode = 1;
});
server.on('exit', (code, signal) => {
  if (signal) process.exitCode = 1;
  else process.exitCode = code ?? 1;
});