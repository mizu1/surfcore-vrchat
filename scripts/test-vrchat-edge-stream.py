"""Verify Edge-format audio starts playing before the next MP3 chunk arrives."""
import argparse
import asyncio
import importlib
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'plugins' / 'surfcore' / 'runtime'))
edge = importlib.import_module('vrchat-edge-tts')
voice = importlib.import_module('vrchat-voice')


async def check(output):
    ffmpeg = edge.find_ffmpeg()
    mp3 = subprocess.check_output([
        ffmpeg, '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
        '-ar', '24000', '-b:a', '48k', '-f', 'mp3', 'pipe:1',
    ])
    first_write = asyncio.Event()
    notify = asyncio.get_running_loop().call_soon_threadsafe
    written = 0
    device = {'rate': 48000, 'channels': 2, 'index': 1, 'name': 'test sink'}

    async def deliver(_text, _args):
        midpoint = len(mp3) // 2
        yield mp3[:midpoint]
        await asyncio.wait_for(first_write.wait(), timeout=4)
        yield mp3[midpoint:]

    def write(pcm):
        nonlocal written
        assert len(pcm) % 4 == 0
        written += len(pcm)
        notify(first_write.set)

    args = argparse.Namespace(vendor='', device='', volume=0.7)
    with (patch.object(edge, 'audio_chunks', deliver),
          patch.object(voice, 'load_pyaudio') as audio,
          patch.object(voice, 'pick_output', return_value=device)):
        stream = audio.return_value.PyAudio.return_value.open.return_value
        stream.write.side_effect = write
        result = await edge.stream_to_device('test', args, ffmpeg, output)
    assert result['device'] == device['name'] and result['firstAudioMs'] >= 0
    assert written > 700000 and 3990 <= edge.wav_duration_ms(output) <= 4100
    assert stream.stop_stream.called and stream.close.called


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as root:
        asyncio.run(check(str(Path(root) / 'out.wav')))
    print('Edge MP3 streams to PCM before input ends, with a complete WAV cache')
