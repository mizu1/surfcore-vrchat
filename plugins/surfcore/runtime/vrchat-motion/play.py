"""Play a single ARDY motion from stdin through GlassVR and VRChat OSC."""

import argparse
import io
import json
import math
import sys
import zipfile

MAX_DOWNLOAD = 8 * 1024 * 1024
MAX_UNPACKED = 16 * 1024 * 1024
FRAMED_ARRAYS = {
    "posed_joints": (77, 3),
    "global_rot_mats": (77, 3, 3),
    "local_rot_mats": (77, 3, 3),
    "root_positions": (3,),
    "smooth_root_pos": (3,),
    "foot_contacts": (6,),
    "global_root_heading": (2,),
}


def validate_archive(stream):
    """Check NPY headers before NumPy allocates arrays from the remote clip."""
    from numpy.lib import format as npy

    with zipfile.ZipFile(stream) as archive:
        entries = archive.infolist()
        names = {entry.filename for entry in entries}
        if len(names) != len(entries) or sum(entry.file_size for entry in entries) > MAX_UNPACKED:
            raise ValueError("invalid archive size or duplicate members")
        if not {"posed_joints.npy", "global_rot_mats.npy"}.issubset(names):
            raise ValueError("expected SOMA77 positions and global rotations")
        frames = {}
        for entry in entries:
            name = entry.filename.removesuffix(".npy")
            if entry.filename != name + ".npy" or name not in {*FRAMED_ARRAYS, "fps", "text"}:
                raise ValueError("unexpected SOMA77 member")
            with archive.open(entry) as member:
                version = npy.read_magic(member)
                if version == (1, 0):
                    shape, _, dtype = npy.read_array_header_1_0(member)
                elif version == (2, 0):
                    shape, _, dtype = npy.read_array_header_2_0(member)
                else:
                    raise ValueError("unsupported NPY header version")
                kinds = "US" if name == "text" else "biuf"
                if dtype.kind not in kinds or math.prod(shape) * dtype.itemsize != entry.file_size - member.tell():
                    raise ValueError("invalid NPY data size or dtype")
                if name in FRAMED_ARRAYS:
                    tail = FRAMED_ARRAYS[name]
                    if len(shape) == len(tail) + 2 and shape[0] == 1:
                        shape = shape[1:]
                    if not shape or shape[1:] != tail or not 1 <= shape[0] <= 1200:
                        raise ValueError("invalid SOMA77 frame shape")
                    frames[name] = shape[0]
                elif math.prod(shape) != 1:
                    raise ValueError("expected a scalar for fps or text")
    if len(set(frames.values())) != 1:
        raise ValueError("inconsistent SOMA77 frame counts")


def prepare_clip(data, height, profile):
    import numpy as np
    from vdvr.ardy import ArdySource

    if not 0 < len(data) <= MAX_DOWNLOAD:
        raise ValueError("invalid NPZ download size")
    stream = io.BytesIO(data)
    validate_archive(stream)
    stream.seek(0)
    with np.load(stream, allow_pickle=False) as arrays:
        fps = float(arrays["fps"].item()) if "fps" in arrays else 30.0
        frames = arrays["posed_joints"].shape[-3]
        if not 1 <= fps <= 120 or frames / fps > 12:
            raise ValueError("invalid motion frame rate or duration")
        for name in FRAMED_ARRAYS:
            if name in arrays and not np.isfinite(arrays[name]).all():
                raise ValueError("motion contains non-finite coordinates")
    stream.seek(0)
    return ArdySource(stream, height=height, profile=profile, allow_pickle=False)


def play_clip(source, config):
    from vdvr.ardy import ArdyPlayer

    player = ArdyPlayer(source, config, return_seconds=1.2, verbose=False)
    player.run()
    if not (player.glass.sent_packets and player.osc.tracker_packets):
        return {"ok": False, "code": "udp"}
    return {"ok": True, "frames": source.frames, "seconds": round(source.duration, 2)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--height", type=float, default=1.70)
    parser.add_argument("--osc-host", default="127.0.0.1")
    parser.add_argument("--osc-port", type=int, default=9000)
    args = parser.parse_args()
    try:
        from vdvr import config
        from vdvr.ardy import ArdyPlayer  # Check the playback module and NumPy.
    except ImportError:
        return {"ok": False, "code": "dependencies"}
    if args.check:
        return {"ok": True}

    cfg = config.load()
    cfg["vrchat"].update(host=args.osc_host, port=args.osc_port)
    try:
        source = prepare_clip(sys.stdin.buffer.read(MAX_DOWNLOAD + 1), args.height, cfg["body"]["profile"])
    except (ValueError, OSError, OverflowError, TypeError, IndexError, zipfile.BadZipFile):
        return {"ok": False, "code": "bad-motion"}
    try:
        return play_clip(source, cfg)
    except (ValueError, OSError):
        return {"ok": False, "code": "udp"}


if __name__ == "__main__":
    result = main()
    print(json.dumps(result), flush=True)
    sys.exit(0 if result["ok"] else 1)
