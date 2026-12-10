#!/usr/bin/env python3
"""Edge 在线语音转 24k 单声道 WAV，也可在转换时同步写入播放设备。

为什么用 Python：
  edge-tts 只提供 MP3（服务端固定格式），Windows 没有内置 ffmpeg 命令；
  Python 生态有 edge-tts + imageio-ffmpeg（wheel 自带 ffmpeg 二进制），
  比自己实现 WebSocket/MP3 解码可靠。

stdin 传文本（UTF-8），stdout 一行 JSON，避免 Windows 命令行长度/编码问题。
"""
from __future__ import annotations

import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
import importlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def emit(payload: dict) -> None:
    try:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def find_ffmpeg() -> str:
    if os.environ.get("EDGE_FFMPEG") and os.path.isfile(os.environ["EDGE_FFMPEG"]):
        return os.environ["EDGE_FFMPEG"]
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"找不到 ffmpeg：{exc}") from exc


async def audio_chunks(text: str, args):
    import edge_tts
    kwargs = {"proxy": args.proxy} if args.proxy else {}
    communicate = edge_tts.Communicate(text, args.voice, rate=args.rate, pitch=args.pitch, **kwargs)
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            yield chunk["data"]


async def synth(text: str, args, mp3_path: str) -> None:
    wrote = False
    with open(mp3_path, "wb") as fh:
        async for chunk in audio_chunks(text, args):
            fh.write(chunk)
            wrote = True
    if not wrote or os.path.getsize(mp3_path) <= 0:
        raise RuntimeError("Edge TTS 没有返回音频（检查网络/声音名）")


async def stream_to_device(text: str, args, ffmpeg: str, wav_tmp: str) -> dict:
    """Decode Edge MP3 once for the device and save a volume-independent WAV."""
    voice = importlib.import_module("vrchat-voice")
    voice.add_vendor(args.vendor)
    pyaudio = voice.load_pyaudio()
    device = voice.pick_output(pyaudio, args.device)
    rate, channels = device["rate"], device["channels"]
    volume = max(0.1, min(2.0, args.volume))
    # Small probe and flush each output packet so FFmpeg can emit PCM before EOF.
    decoder = await asyncio.create_subprocess_exec(
        ffmpeg, "-y", "-loglevel", "error", "-f", "mp3", "-probesize", "4096",
        "-analyzeduration", "1", "-i", "pipe:0", "-map", "0:a:0",
        "-af", f"volume={volume}", "-ar", str(rate), "-ac", str(channels),
        "-flush_packets", "1", "-f", "s16le", "pipe:1",
        "-map", "0:a:0", "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", wav_tmp,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    started = time.monotonic()

    async def write_mp3():
        async for chunk in audio_chunks(text, args):
            decoder.stdin.write(chunk)
            await decoder.stdin.drain()

    async def feed():
        try:
            await asyncio.wait_for(write_mp3(), timeout=60)
        except asyncio.TimeoutError as exc:
            raise RuntimeError("Edge 音频流超过 60 秒仍未结束") from exc
        finally:
            decoder.stdin.close()

    feed_task = asyncio.create_task(feed())
    stderr_task = asyncio.create_task(decoder.stderr.read())
    api = stream = None
    first = None
    loop = asyncio.get_running_loop()
    output = ThreadPoolExecutor(max_workers=1)

    def write_pcm(pcm):
        nonlocal api, stream, first
        if stream is None:
            api = pyaudio.PyAudio()
            stream = api.open(format=pyaudio.paInt16, channels=channels, rate=rate,
                              output=True, output_device_index=device["index"], frames_per_buffer=1024)
            first = time.monotonic()
        stream.write(pcm)

    def close_output():
        try:
            if stream is not None:
                stream.close()
        finally:
            if api is not None:
                api.terminate()

    try:
        # Whole frames also let PortAudio infer frame counts from each write.
        while True:
            try:
                pcm = await decoder.stdout.readexactly(1024 * channels * 2)
            except asyncio.IncompleteReadError as exc:
                pcm = exc.partial
            if not pcm:
                break
            await loop.run_in_executor(output, write_pcm, pcm)
        await feed_task
        status = await decoder.wait()
        stderr = await stderr_task
        if status or first is None:
            raise RuntimeError(f"Edge 音频解码失败：{stderr.decode('utf-8', 'replace').strip()[:220] or '没有返回可播放的音频'}")
        await loop.run_in_executor(output, stream.stop_stream)
        return {"device": device["name"], "ms": round((time.monotonic() - first) * 1000),
                "firstAudioMs": round((first - started) * 1000)}
    finally:
        if decoder.returncode is None:
            try:
                decoder.kill()
            except ProcessLookupError:
                pass
        feed_task.cancel()
        await asyncio.gather(feed_task, stderr_task, return_exceptions=True)
        await decoder.wait()
        try:
            await loop.run_in_executor(output, close_output)
        finally:
            output.shutdown()


def wav_duration_ms(path: str) -> int:
    import wave
    try:
        with wave.open(path, "rb") as fh:
            rate = fh.getframerate() or 24000
            return int(round(fh.getnframes() * 1000 / rate))
    except Exception:
        return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--voice", default="zh-CN-XiaoxiaoNeural")
    parser.add_argument("--rate", default="+0%")
    parser.add_argument("--pitch", default="+0Hz")
    parser.add_argument("--proxy", default="")
    parser.add_argument("--out", required=True)
    parser.add_argument("--play", action="store_true")
    parser.add_argument("--device", default="CABLE Input")
    parser.add_argument("--vendor", default="")
    parser.add_argument("--volume", type=float, default=1.0)
    args = parser.parse_args()

    text = sys.stdin.read().strip()
    if not text:
        emit({"ok": False, "code": "edge.empty-text", "error": "要合成的内容是空的"})
        return 2
    try:
        import edge_tts  # noqa: F401
    except Exception as exc:  # noqa: BLE001
        emit({
            "ok": False,
            "code": "edge.missing-deps",
            "error": f"缺少 edge-tts：{exc}",
            "hint": "python -m pip install edge-tts imageio-ffmpeg",
        })
        return 3
    try:
        ffmpeg = find_ffmpeg()
    except Exception as exc:  # noqa: BLE001
        emit({
            "ok": False,
            "code": "edge.missing-ffmpeg",
            "error": str(exc),
            "hint": "安装 ffmpeg，或 python -m pip install imageio-ffmpeg",
        })
        return 4

    out = os.path.abspath(args.out)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    mp3 = None
    wav_tmp = f"{out}.{os.getpid()}.tmp.wav"
    try:
        if args.play:
            playback = asyncio.run(stream_to_device(text, args, ffmpeg, wav_tmp))
            os.replace(wav_tmp, out)
            emit({"ok": True, "path": out, "voice": args.voice, "durationMs": wav_duration_ms(out), **playback})
            return 0
        fd, mp3 = tempfile.mkstemp(prefix="edge-", suffix=".mp3")
        os.close(fd)
        asyncio.run(synth(text, args, mp3))
        try:
            subprocess.run(
                [ffmpeg, "-y", "-loglevel", "error", "-i", mp3, "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", "-f", "wav", wav_tmp],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
        except subprocess.CalledProcessError as exc:
            detail = (exc.stderr or b"").decode("utf-8", "replace")[:240]
            raise RuntimeError(f"ffmpeg 转换失败：{detail or exc}") from exc
        os.replace(wav_tmp, out)
        emit({"ok": True, "path": out, "voice": args.voice, "durationMs": wav_duration_ms(out)})
        return 0
    except Exception as exc:  # noqa: BLE001
        emit({
            "ok": False,
            "code": "edge.synth-failed",
            "error": str(exc)[:300],
            "hint": "检查网络/声音名；Edge TTS 是微软在线服务，偶发 401/503 可重试",
        })
        return 1
    finally:
        for path in (mp3, wav_tmp):
            try:
                if path and os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
