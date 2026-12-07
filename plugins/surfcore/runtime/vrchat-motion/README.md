Vendored from mizu1/deskvr-vrchat at
d9fd1610fad3c436666773029ffb3a38ec2b656e (MIT, see LICENSE).

This copy includes the SOMA77 retargeting, one-shot player and GlassVR/OSC
transport. SurfCore's `play.py` validates an NPZ from stdin and runs the player
with NumPy. Local changes let the loader read an in-memory file and count
successfully sent OSC tracker packets.
