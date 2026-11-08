#!/usr/bin/env python3
"""Edge TTS 合成：文本 → Microsoft Edge 在线语音 → 24k 单声道 WAV。

为什么用 Python：
  edge-tts 只提供 MP3（服务端固定格式），Windows 没有内置 ffmpeg 命令；
  Python 生态有 edge-tts + imageio-ffmpeg（wheel 自带 ffmpeg 二进制），
  比自己实现 WebSocket/MP3 解码可靠。

stdin 传文本（UTF-8），stdout 一行 JSON，避免 Windows 命令行长度/编码问题。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile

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


async def synth(text: str, voice: str, rate: str, pitch: str, proxy: str, mp3_path: str) -> None:
    import edge_tts
    kwargs = {}
    if proxy:
        kwargs["proxy"] = proxy
    communicate = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch, **kwargs)
    wrote = False
    with open(mp3_path, "wb") as fh:
        async for chunk in communicate.stream():
            if chunk.get("type") == "audio" and chunk.get("data"):
                fh.write(chunk["data"])
                wrote = True
    if not wrote or os.path.getsize(mp3_path) <= 0:
        raise RuntimeError("Edge TTS 没有返回音频（检查网络/声音名）")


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
    fd, mp3 = tempfile.mkstemp(prefix="edge-", suffix=".mp3")
    os.close(fd)
    wav_tmp = f"{out}.{os.getpid()}.tmp.wav"
    try:
        asyncio.run(synth(text, args.voice, args.rate, args.pitch, args.proxy, mp3))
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
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
