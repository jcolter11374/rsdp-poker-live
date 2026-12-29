# Turns a folder of screencast frames named <epoch>.jpg into a constant 30fps mp4 and prints mark offsets.
import os, sys, json, subprocess
d, out = sys.argv[1], sys.argv[2]
fs = sorted(f for f in os.listdir(d) if f.endswith('.jpg'))
ts = [float(f[:-4]) for f in fs]
with open('/tmp/trailer-frames.txt', 'w') as w:
    for i, f in enumerate(fs):
        dur = (ts[i + 1] - ts[i]) if i + 1 < len(fs) else 0.5
        w.write(f"file '{d}/{f}'\nduration {dur:.4f}\n")
    w.write(f"file '{d}/{fs[-1]}'\n")
subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', '/tmp/trailer-frames.txt', '-vsync', 'cfr', '-r', '30', '-c:v', 'libx264', '-crf', '14', '-g', '15', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', out], check=True)
marks = json.load(open(os.path.join(os.path.dirname(d), 'marks.json')))
print(os.path.basename(d), 'start', ts[0], 'len', ts[-1] - ts[0], 'frames', len(fs))
for t, n in marks: print(f"  {t - ts[0]:8.2f}s  f{round((t - ts[0]) * 30):6d}  {n}")
