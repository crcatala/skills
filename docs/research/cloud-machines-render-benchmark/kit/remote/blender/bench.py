"""Cycles CPU settings and a short camera move for the Classroom scene.

blender -b classroom/classroom.blend --python blender/bench.py -o OUT/f_#### -s A -e B -a -- RES SAMPLES
"""
import sys
import bpy
from mathutils import Vector

args = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
res = args[0] if args else "720"
samples = int(args[1]) if len(args) > 1 else 16
width, height = {"720": (1280, 720), "1080": (1920, 1080)}[res]

scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = samples
scene.cycles.use_adaptive_sampling = False
scene.cycles.use_denoising = True
scene.cycles.denoiser = "OPENIMAGEDENOISE"
scene.cycles.seed = 0
scene.cycles.use_animated_seed = False
scene.render.resolution_x, scene.render.resolution_y = width, height
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.render.use_persistent_data = True

# A slow 0.6 m truck to the side over 48 frames (2 s at 24 fps).
cam = scene.camera
base = cam.location.copy()
side = cam.matrix_world.to_quaternion() @ Vector((0.6, 0.0, 0.0))
for frame, t in ((1, 0.0), (48, 1.0)):
    cam.location = base + side * t
    cam.keyframe_insert("location", frame=frame)
print(f"bench: {width}x{height}, {samples} samples, Cycles CPU, threads={scene.render.threads}")
