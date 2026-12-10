#!/usr/bin/env python3
"""VRChat 语音输出：把 TTS 生成的 WAV 播放到虚拟麦克风（默认 VB-Cable 的 CABLE Input）。

VRChat 的麦克风选的是 "CABLE Output"；声音必须写进 "CABLE Input" 这个**播放**设备，
VRChat 才能从 CABLE Output 读到。这个脚本只负责“把 WAV 放到指定输出设备”，
TTS 合成本身仍由 SurfCore 的 voxd（src/voice-tts.js）完成。

依赖与耳朵共用：~/.dsh/surfcore/vrchat/ear-vendor 里的 pyaudiowpatch + 系统 numpy。

stdout 一行 JSON：
  {"type":"devices","devices":[{"index":5,"name":"CABLE Input ...","channels":2,"rate":48000}]}
  {"type":"played","ok":true,"device":"...","ms":1234}
  {"type":"error","code":"voice.device-not-found","error":"..."}
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import wave

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def emit(payload: dict) -> None:
    try:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def add_vendor(path: str) -> None:
    if path and os.path.isdir(path) and path not in sys.path:
        sys.path.insert(0, path)


def load_numpy():
    try:
        import numpy as np
        return np
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "code": "voice.missing-numpy", "error": f"缺少 numpy：{exc}"})
        raise SystemExit(2)


def load_pyaudio():
    try:
        import pyaudiowpatch as pyaudio
        return pyaudio
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "code": "voice.missing-deps", "error": f"缺少 pyaudiowpatch：{exc}",
              "hint": "在设置页点「安装耳朵依赖」，或 pip install --target ~/.dsh/surfcore/vrchat/ear-vendor pyaudiowpatch"})
        raise SystemExit(3)


def list_output_devices(pyaudio) -> list:
    api = pyaudio.PyAudio()
    out = []
    try:
        default_index = -1
        try:
            default_index = int(api.get_default_output_device_info().get("index", -1))
        except Exception:
            pass
        for index in range(api.get_device_count()):
            info = api.get_device_info_by_index(index)
            channels = int(info.get("maxOutputChannels") or 0)
            if channels <= 0:
                continue
            out.append({
                "index": index,
                "name": str(info.get("name") or ""),
                "channels": channels,
                "rate": int(info.get("defaultSampleRate") or 48000),
                "default": index == default_index,
            })
    finally:
        api.terminate()
    return out


def pick_output(pyaudio, wanted: str):
    devices = list_output_devices(pyaudio)
    if not devices:
        raise RuntimeError("没有可用的播放设备")
    if wanted:
        text = wanted.strip().lower()
        try:
            index = int(text)
            for item in devices:
                if item["index"] == index:
                    return item
        except ValueError:
            pass
        for item in devices:
            if text in item["name"].lower():
                return item
        names = "、".join(d["name"] for d in devices[:8])
        raise RuntimeError(f"找不到输出设备「{wanted}」；现有：{names}")
    for item in devices:
        if item.get("default"):
            return item
    return devices[0]


def read_wav(path: str):
    with wave.open(path, "rb") as fh:
        channels = fh.getnchannels()
        width = fh.getsampwidth()
        rate = fh.getframerate()
        frames = fh.readframes(fh.getnframes())
    if width != 2:
        raise RuntimeError(f"只支持 16-bit WAV，当前 {width * 8}-bit")
    return frames, channels, rate


def resample(np, pcm, src_rate: int, dst_rate: int, src_channels: int, dst_channels: int):
    data = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
    if src_channels > 1:
        usable = (data.size // src_channels) * src_channels
        data = data[:usable].reshape(-1, src_channels).mean(axis=1)
    if src_rate != dst_rate and data.size:
        count = max(1, int(round(data.size * dst_rate / src_rate)))
        data = np.interp(np.linspace(0, data.size - 1, count), np.arange(data.size), data)
    if dst_channels > 1:
        data = np.repeat(data.reshape(-1, 1), dst_channels, axis=1).reshape(-1)
    return np.clip(data * 32767.0, -32768, 32767).astype(np.int16)


def play(pyaudio, np, args) -> int:
    device = pick_output(pyaudio, args.device)
    pcm, src_channels, src_rate = read_wav(args.file)
    rate = int(device["rate"] or 48000)
    channels = max(1, int(device["channels"] or 2))
    data = resample(np, pcm, src_rate, rate, src_channels, channels)
    volume = max(0.1, min(2.0, float(args.volume)))
    if volume != 1.0:
        data = np.clip(data.astype(np.float32) * volume, -32768, 32767).astype(np.int16)

    p = pyaudio.PyAudio()
    started = time.time()
    try:
        stream = p.open(
            format=pyaudio.paInt16,
            channels=channels,
            rate=rate,
            output=True,
            output_device_index=int(device["index"]),
            frames_per_buffer=1024,
        )
        stream.start_stream()
        raw = data.tobytes()
        chunk = max(2, channels * 2) * 1024
        for offset in range(0, len(raw), chunk):
            stream.write(raw[offset:offset + chunk])
        stream.stop_stream()
        stream.close()
    finally:
        try:
            p.terminate()
        except Exception:
            pass
    emit({
        "type": "played",
        "ok": True,
        "device": device["name"],
        "index": device["index"],
        "ms": int((time.time() - started) * 1000),
    })
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--vendor", default="")
    parser.add_argument("--list-output", action="store_true")
    parser.add_argument("--play", dest="file", default="")
    parser.add_argument("--device", default="CABLE Input")
    parser.add_argument("--volume", type=float, default=1.0)
    args = parser.parse_args()

    add_vendor(args.vendor)
    pyaudio = load_pyaudio()
    if args.list_output:
        emit({"type": "devices", "devices": list_output_devices(pyaudio)})
        return 0
    if not args.file:
        emit({"type": "error", "code": "voice.no-file", "error": "缺少 --play <wav>"})
        return 2
    np = load_numpy()
    try:
        return play(pyaudio, np, args)
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "code": "voice.play-failed", "error": str(exc)[:300]})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
