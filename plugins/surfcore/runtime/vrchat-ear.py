#!/usr/bin/env python3
"""VRChat "耳朵"：用 WASAPI loopback 听游戏/系统输出，按句切音频并 POST 给 SurfCore。

为什么是 Python：
  · Node 没有原生 WASAPI loopback；仓库也不想为采集音频再加 node-gyp 原生模块。
  · pyaudiowpatch 是 PyAudio 的 WASAPI 分支，能直接录默认扬声器的 Loopback（不需要 Stereo Mix，
    也不要求把 VRChat 改到 VB-Cable）。
  · 依赖只有 pyaudiowpatch（PortAudio DLL 随 wheel）+ numpy（系统已有）。装在
    ~/.dsh/surfcore/vrchat/ear-vendor，插件用 --vendor 指过来。

工作方式：
  默认扬声器 Loopback → 30ms 帧 → 能量 VAD（自适应噪声底 + 滞回）→ 一句话结束
  → 16k 单声道 PCM16 → POST {baseUrl}{api}/asr?sampleRate=16000&channels=1
  → SurfCore 调 MOSS，把说话人/文本当上下文 + 截图送进 VRChat 会话。

stdout 一行一个 JSON（给 Node 读）：
  {"type":"ready","device":"...","index":41,"rate":48000,"channels":2}
  {"type":"speech","ms":1230}
  {"type":"segment","ms":1230,"bytes":39360,"ok":true,"latencyMs":...}
  {"type":"segment-error","ms":1230,"ok":false,"code":"...","error":"..."}
  {"type":"error","code":"ear.missing-deps","error":"..."}
  {"type":"bye"}
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import queue
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque

FRAME_MS = 30
TARGET_RATE = 16000
TARGET_SAMPLES = TARGET_RATE * FRAME_MS // 1000  # 480

# Node 按 UTF-8 读 stdout；Windows 控制台默认 cp936 会把中文设备名写坏。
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
        import numpy as np  # noqa: F401
        return np
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "code": "ear.missing-numpy", "error": f"缺少 numpy：{exc}"})
        raise SystemExit(2)


def load_pyaudio():
    try:
        import pyaudiowpatch as pyaudio
        return pyaudio
    except Exception as exc:  # noqa: BLE001
        emit({
            "type": "error",
            "code": "ear.missing-deps",
            "error": f"缺少 pyaudiowpatch：{exc}",
            "hint": "在设置页点「安装耳朵依赖」，或运行 python -m pip install --target ~/.dsh/surfcore/vrchat/ear-vendor pyaudiowpatch",
        })
        raise SystemExit(3)


def parent_alive(pid: int) -> bool:
    if pid <= 0:
        return True
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            # WAIT_OBJECT_0 = 已退出；WAIT_TIMEOUT = 还活着
            return kernel32.WaitForSingleObject(handle, 0) != 0
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return True


def to_mono_16k(np, raw: bytes, rate: int, channels: int):
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        usable = (audio.size // channels) * channels
        audio = audio[:usable].reshape(-1, channels).mean(axis=1)
    if rate != TARGET_RATE:
        if audio.size == 0:
            return np.zeros(TARGET_SAMPLES, dtype=np.int16)
        count = max(1, int(round(audio.size * TARGET_RATE / rate)))
        audio = np.interp(np.linspace(0, audio.size - 1, count), np.arange(audio.size), audio)
    if audio.size < TARGET_SAMPLES:
        audio = np.pad(audio, (0, TARGET_SAMPLES - audio.size))
    elif audio.size > TARGET_SAMPLES:
        audio = audio[:TARGET_SAMPLES]
    return np.clip(audio * 32767.0, -32768, 32767).astype(np.int16)


def frame_db(np, frame) -> float:
    if frame.size == 0:
        return -120.0
    rms = float(np.sqrt(np.mean((frame.astype(np.float32) / 32768.0) ** 2)))
    return 20.0 * np.log10(max(rms, 1e-7))


def load_webrtcvad(level: int):
    """WebRTC VAD：纯特征（GMM）的人声/非人声判别，20KB 的 C 扩展。"""
    try:
        import webrtcvad
        return webrtcvad.Vad(max(0, min(3, int(level))))
    except Exception as exc:  # noqa: BLE001
        emit({
            "type": "warning",
            "code": "ear.vad-missing",
            "error": f"缺少 webrtcvad：{exc}",
            "hint": "设置页点「安装耳朵依赖」；没有它时只按频谱特征过滤",
        })
        return None


def load_silero(model_path: str, np):
    """Silero VAD（ONNX）：比 WebRTC 更稳，音乐/警报/噪声不容易误判成人声。"""
    try:
        if not model_path or not os.path.isfile(model_path):
            return None
        import onnxruntime as ort
        return ort.InferenceSession(model_path, providers=["CPUExecutionProvider"])
    except Exception as exc:  # noqa: BLE001
        emit({
            "type": "warning",
            "code": "ear.silero-missing",
            "error": f"Silero VAD 不可用：{exc}",
            "hint": "设置页点「安装耳朵依赖」；没有它时退回 WebRTC + 频谱特征",
        })
        return None


def silero_ratio(session, np, pcm) -> float:
    """逐 512 样本（+64 context）跑 Silero，返回概率 > 0.5 的帧占比。"""
    if session is None:
        return -1.0
    data = pcm.astype(np.float32) / 32768.0
    if data.size == 0:
        return 0.0
    state = np.zeros((2, 1, 128), dtype=np.float32)
    context = np.zeros(64, dtype=np.float32)
    sr = np.array(TARGET_RATE, dtype=np.int64)
    probs = []
    for start in range(0, max(1, data.size - 512 + 1), 512):
        chunk = data[start:start + 512]
        if chunk.size < 512:
            chunk = np.pad(chunk, (0, 512 - chunk.size))
        x = np.concatenate([context, chunk]).reshape(1, -1).astype(np.float32)
        try:
            output, state = session.run(None, {"input": x, "state": state, "sr": sr})
            probs.append(float(output[0][0]))
            context = chunk[-64:]
        except Exception:
            return -1.0
    return float(np.mean(np.array(probs) > 0.5)) if probs else 0.0
def voice_ratio(vad, pcm) -> float:
    """WebRTC VAD 判定为人声的 30ms 帧占比；没有 VAD 返回 -1。"""
    if vad is None:
        return -1.0
    usable = (pcm.size // TARGET_SAMPLES) * TARGET_SAMPLES
    if usable <= 0:
        return 0.0
    frames = pcm[:usable].reshape(-1, TARGET_SAMPLES)
    voiced = 0
    for frame in frames:
        try:
            if vad.is_speech(frame.tobytes(), TARGET_RATE):
                voiced += 1
        except Exception:
            pass
    return voiced / len(frames)


def spectral_features(np, pcm):
    """人声的频谱特征：300–3400Hz 能量占比 + 频谱平坦度（越低越像人声/音乐）。"""
    data = pcm.astype(np.float32) / 32768.0
    size = 512
    hop = 512
    if data.size < size:
        data = np.pad(data, (0, size - data.size))
    window = np.hanning(size).astype(np.float32)
    accum = np.zeros(size // 2 + 1, dtype=np.float64)
    count = 0
    for start in range(0, data.size - size + 1, hop):
        accum += np.abs(np.fft.rfft(data[start:start + size] * window)) ** 2
        count += 1
        if count >= 200:  # 最多看 200 帧（约 6 秒），长段不拖慢
            break
    if count == 0:
        return 0.0, 1.0
    psd = accum / count + 1e-12
    freqs = np.fft.rfftfreq(size, 1.0 / TARGET_RATE)
    total = float(psd[(freqs >= 80) & (freqs <= 7600)].sum()) + 1e-12
    band = float(psd[(freqs >= 300) & (freqs <= 3400)].sum())
    voice_band = band / total
    flat_slice = psd[(freqs >= 100) & (freqs <= 4000)]
    flatness = float(np.exp(np.mean(np.log(flat_slice + 1e-12))) / (np.mean(flat_slice) + 1e-12))
    return voice_band, min(1.0, max(0.0, flatness))


def voice_verdict(np, pcm, vad, silero, args) -> dict:
    sil = silero_ratio(silero, np, pcm)
    ratio = voice_ratio(vad, pcm)
    band, flatness = spectral_features(np, pcm)
    reason = ""
    mode = "silero" if sil >= 0 else "webrtc+spectral"
    if sil >= 0:
        # Silero 主导；再加一条硬性频谱底线：300–3400Hz 占比 <0.25 的几乎不可能是人声
        # （游戏低频音乐/撞击声常见 0.1~0.2），即使 Silero 偶尔误判也丢掉。
        if band < 0.25:
            reason = "voice-band"
        elif sil < float(args.min_voice_ratio):
            reason = "silero-ratio"
    else:
        if ratio >= 0 and ratio < float(args.min_voice_ratio):
            reason = "vad-ratio"
        elif band < float(args.min_voice_band):
            reason = "voice-band"
        elif flatness > float(args.max_flatness):
            reason = "spectral-flatness"
    return {
        "ok": reason == "",
        "reason": reason,
        "filter": mode,
        "sileroRatio": round(float(sil), 3),
        "vadRatio": round(float(ratio), 3),
        "voiceBand": round(float(band), 3),
        "flatness": round(float(flatness), 3),
    }


def read_host(host_file: str) -> dict:
    with open(host_file, "r", encoding="utf-8-sig") as fh:
        data = json.load(fh)
    if not isinstance(data, dict) or not data.get("baseUrl") or not data.get("token"):
        raise ValueError("host.json 缺少 baseUrl/token")
    return data


def post_segment(np, pcm, host_file: str, timeout: float) -> dict:
    host = read_host(host_file)
    base = str(host["baseUrl"]).rstrip("/")
    api = str(host.get("api") or "/dsh-surfcore/vrchat-api")
    url = f"{base}{api}/asr?sampleRate={TARGET_RATE}&channels=1"
    data = pcm.tobytes()
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "x-vrchat-token": str(host["token"]),
            "Content-Type": "application/octet-stream",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
            return json.loads(body) if body else {"ok": True}
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:300]
        # 令牌/端口可能在 DSH 重启后变了：重读 host.json 再试一次。
        if exc.code == 401:
            host = read_host(host_file)
            req = urllib.request.Request(
                url,
                data=data,
                headers={
                    "x-vrchat-token": str(host["token"]),
                    "Content-Type": "application/octet-stream",
                    "Accept": "application/json",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read().decode("utf-8", "replace")
                return json.loads(body) if body else {"ok": True}
        raise RuntimeError(f"HTTP {exc.code}: {detail}") from exc
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(str(exc)) from exc


def list_devices(pyaudio) -> list:
    api = pyaudio.PyAudio()
    out = []
    try:
        default = api.get_default_wasapi_loopback()
        default_index = int(default["index"]) if default else -1
        for index in range(api.get_device_count()):
            info = api.get_device_info_by_index(index)
            if not info.get("isLoopbackDevice"):
                continue
            out.append({
                "index": index,
                "name": str(info.get("name") or ""),
                "rate": int(info.get("defaultSampleRate") or 48000),
                "channels": int(info.get("maxInputChannels") or 2),
                "default": index == default_index,
            })
    finally:
        api.terminate()
    return out


def pick_device(pyaudio, wanted: str):
    api = pyaudio.PyAudio()
    try:
        if wanted:
            index = int(wanted)
            info = api.get_device_info_by_index(index)
            if not info.get("isLoopbackDevice"):
                raise RuntimeError(f"设备 {index} 不是 Loopback 设备；用 --list 查看")
            return info
        return api.get_default_wasapi_loopback()
    finally:
        api.terminate()


def run_capture(np, pyaudio, args) -> None:
    device = pick_device(pyaudio, args.device)
    index = int(device["index"])
    rate = int(device.get("defaultSampleRate") or 48000)
    channels = max(1, int(device.get("maxInputChannels") or 2))
    emit({
        "type": "ready",
        "device": str(device.get("name") or ""),
        "index": index,
        "rate": rate,
        "channels": channels,
    })

    p = pyaudio.PyAudio()
    frames_per_buffer = max(160, int(rate * FRAME_MS / 1000))
    stream = p.open(
        format=pyaudio.paInt16,
        channels=channels,
        rate=rate,
        input=True,
        input_device_index=index,
        frames_per_buffer=frames_per_buffer,
    )
    stream.start_stream()

    threshold = float(args.threshold_db)
    silence_needed = max(1, int(round(float(args.silence_ms) / FRAME_MS)))
    min_frames = max(1, int(round(float(args.min_ms) / FRAME_MS)))
    max_frames = max(min_frames, int(round(float(args.max_ms) / FRAME_MS)))
    pre_roll = deque(maxlen=max(1, int(round(300 / FRAME_MS))))
    vad = load_webrtcvad(args.vad_level)
    silero = load_silero(args.silero_model, np)
    emit({"type": "filter", "filter": "silero" if silero is not None else "webrtc+spectral"})

    in_speech = False
    silence_frames = 0
    segment = []
    noise_db = -60.0
    last_parent_check = 0.0

    # 网络 POST 不能阻塞采集循环：否则 ASR 的 1~2 秒里 PortAudio 缓冲区会堆积/丢帧。
    post_queue: queue.Queue = queue.Queue(maxsize=32)

    def post_worker() -> None:
        while True:
            item = post_queue.get()
            if item is None:
                return
            pcm, duration_ms = item
            started_at = time.time()
            try:
                result = post_segment(np, pcm, args.host_file, float(args.asr_timeout))
                emit({
                    "type": "segment",
                    "ms": duration_ms,
                    "bytes": int(pcm.size * 2),
                    "ok": bool(result.get("ok", True)),
                    "latencyMs": int((time.time() - started_at) * 1000),
                    "sessionId": result.get("sessionId"),
                })
            except Exception as exc:  # noqa: BLE001
                emit({"type": "segment-error", "ms": duration_ms, "ok": False, "error": str(exc)[:300]})

    worker = threading.Thread(target=post_worker, name="vrchat-ear-post", daemon=True)
    worker.start()

    def finish() -> None:
        nonlocal in_speech, silence_frames, segment
        if segment:
            duration_ms = int(len(segment) * FRAME_MS)
            if duration_ms >= args.min_ms:
                pcm = np.concatenate(segment)
                verdict = voice_verdict(np, pcm, vad, silero, args)
                if not verdict["ok"]:
                    emit({
                        "type": "drop",
                        "ms": duration_ms,
                        "reason": verdict["reason"],
                        "sileroRatio": verdict["sileroRatio"],
                        "vadRatio": verdict["vadRatio"],
                        "voiceBand": verdict["voiceBand"],
                        "flatness": verdict["flatness"],
                    })
                else:
                    emit({"type": "speech", "ms": duration_ms})
                    try:
                        post_queue.put_nowait((pcm, duration_ms))
                    except queue.Full:
                        emit({"type": "segment-error", "ms": duration_ms, "ok": False, "error": "发送队列满，丢弃这一段"})
        segment = []
        in_speech = False
        silence_frames = 0

    try:
        while True:
            now = time.time()
            if args.parent_pid > 0 and now - last_parent_check > 1.0:
                last_parent_check = now
                if not parent_alive(args.parent_pid):
                    break
            try:
                raw = stream.read(frames_per_buffer, exception_on_overflow=False)
            except Exception as exc:  # noqa: BLE001
                emit({"type": "error", "code": "ear.read-failed", "error": str(exc)[:300]})
                time.sleep(0.2)
                continue
            frame = to_mono_16k(np, raw, rate, channels)
            db = frame_db(np, frame)
            speech = db > max(threshold, noise_db + 6.0)
            if speech:
                if not in_speech:
                    in_speech = True
                    segment = list(pre_roll)
                    segment.append(frame)
                    silence_frames = 0
                else:
                    segment.append(frame)
                    silence_frames = 0
                if len(segment) >= max_frames:
                    finish()
            elif in_speech:
                segment.append(frame)
                silence_frames += 1
                if silence_frames >= silence_needed:
                    finish()
            else:
                pre_roll.append(frame)
                noise_db = 0.995 * noise_db + 0.005 * db
    finally:
        try:
            stream.stop_stream()
            stream.close()
        except Exception:
            pass
        try:
            post_queue.put(None, timeout=0.5)
        except Exception:
            pass
        try:
            worker.join(timeout=5)
        except Exception:
            pass
        try:
            p.terminate()
        except Exception:
            pass


def selftest(np, args) -> int:
    """不碰声卡，用合成 PCM 验证切句 + 非人声过滤。"""
    def tone(ms, amp):
        n = TARGET_RATE * ms // 1000
        t = np.arange(n, dtype=np.float32) / TARGET_RATE
        return (np.sin(2 * np.pi * 220 * t) * amp * 32767).astype(np.int16)

    frames = [tone(200, 0.0) for _ in range(10)]
    frames += [tone(30, 0.2) for _ in range(20)]
    frames += [tone(30, 0.0) for _ in range(40)]
    frames += [tone(30, 0.2) for _ in range(10)]
    frames += [tone(30, 0.0) for _ in range(40)]
    segments = []
    in_speech = False
    silence = 0
    current = []
    noise = -60.0
    for frame in frames:
        db = frame_db(np, frame)
        speech = db > max(-38.0, noise + 6.0)
        if speech:
            if not in_speech:
                in_speech = True
                current = [frame]
            else:
                current.append(frame)
            silence = 0
        elif in_speech:
            current.append(frame)
            silence += 1
            if silence >= 20:
                segments.append(len(current) * FRAME_MS)
                current = []
                in_speech = False
                silence = 0
        else:
            noise = 0.995 * noise + 0.005 * db
    if current:
        segments.append(len(current) * FRAME_MS)

    # 一段白噪声：能量 VAD 会当“有声”，特征过滤应判成非人声。
    rng = np.random.default_rng(0)
    noise_pcm = np.clip(rng.normal(0, 0.08, TARGET_RATE) * 32767, -32768, 32767).astype(np.int16)
    vad = load_webrtcvad(args.vad_level)
    silero = load_silero(args.silero_model, np)
    verdict = voice_verdict(np, noise_pcm, vad, silero, args)
    emit({"type": "selftest", "segments": segments, "filter": verdict})
    return 0 if segments and not verdict["ok"] else 1


def resample_full(np, raw: bytes, rate: int, channels: int):
    """整段 WAV 转 16k 单声道；和 to_mono_16k 不同，它不按 30ms 截断。"""
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        usable = (audio.size // channels) * channels
        audio = audio[:usable].reshape(-1, channels).mean(axis=1)
    if rate != TARGET_RATE and audio.size:
        count = max(1, int(round(audio.size * TARGET_RATE / rate)))
        audio = np.interp(np.linspace(0, audio.size - 1, count), np.arange(audio.size), audio)
    return np.clip(audio * 32767.0, -32768, 32767).astype(np.int16)


def check_wav(np, args) -> int:
    import wave
    with wave.open(args.check_wav, "rb") as fh:
        channels = fh.getnchannels()
        width = fh.getsampwidth()
        rate = fh.getframerate()
        raw = fh.readframes(fh.getnframes())
    if width != 2:
        emit({"type": "error", "code": "ear.check-wav-format", "error": "只支持 16-bit WAV"})
        return 2
    pcm = resample_full(np, raw, rate, channels)
    vad = load_webrtcvad(args.vad_level)
    silero = load_silero(args.silero_model, np)
    verdict = voice_verdict(np, pcm, vad, silero, args)
    emit({"type": "check-wav", "file": args.check_wav, "durationMs": int(pcm.size * 1000 / TARGET_RATE), **verdict})
    return 0 if verdict["ok"] else 1


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--host-file", default=os.path.join(os.path.expanduser("~"), ".dsh", "surfcore", "vrchat", "host.json"))
    parser.add_argument("--vendor", default="")
    parser.add_argument("--device", default="")
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--selftest", action="store_true")
    parser.add_argument("--threshold-db", type=float, default=-38.0)
    parser.add_argument("--silence-ms", type=float, default=700.0)
    parser.add_argument("--min-ms", type=float, default=400.0)
    parser.add_argument("--max-ms", type=float, default=15000.0)
    parser.add_argument("--asr-timeout", type=float, default=180.0)
    # 人声过滤：WebRTC VAD 帧占比 + 300–3400Hz 能量占比 + 频谱平坦度。
    parser.add_argument("--vad-level", type=int, default=2)
    parser.add_argument("--min-voice-ratio", type=float, default=0.3)
    parser.add_argument("--min-voice-band", type=float, default=0.45)
    parser.add_argument("--max-flatness", type=float, default=0.55)
    parser.add_argument("--silero-model", default=os.path.join(os.path.expanduser("~"), ".dsh", "surfcore", "vrchat", "models", "silero_vad.onnx"))
    parser.add_argument("--check-wav", default="")
    args = parser.parse_args()

    add_vendor(args.vendor)
    np = load_numpy()
    if args.selftest:
        return selftest(np, args)
    if args.check_wav:
        return check_wav(np, args)
    pyaudio = load_pyaudio()
    if args.list:
        emit({"type": "devices", "devices": list_devices(pyaudio)})
        return 0
    try:
        run_capture(np, pyaudio, args)
    except KeyboardInterrupt:
        pass
    except Exception as exc:  # noqa: BLE001
        emit({"type": "error", "code": "ear.capture-failed", "error": str(exc)[:300]})
        return 1
    finally:
        emit({"type": "bye"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
