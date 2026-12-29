# After a recording: turns the frames into videos and writes src/footage.json, which tells the calm cut where each
# moment is (seconds into each video) and where the felt sits in each still, so every table shot can be lined up.
#   python3 capture/prepare.py /tmp/cap public
import os, sys, json, subprocess
import numpy as np
from PIL import Image
cap, pub = sys.argv[1], sys.argv[2]
here = os.path.dirname(os.path.abspath(__file__))
marks = json.load(open(f'{cap}/marks.json'))
out = {'hero': {}, 'phone': {}, 'felt': {}}
for name in ('hero', 'phone'):
    fs = sorted(float(f[:-4]) for f in os.listdir(f'{cap}/{name}') if f.endswith('.jpg'))
    subprocess.run([sys.executable, f'{here}/frames2mp4.py', f'{cap}/{name}', f'{pub}/{name}.mp4'], check=True, stdout=subprocess.DEVNULL)
    for t, n in marks: out[name][n] = round(t - fs[0], 3)
def felt(path):
    a = np.asarray(Image.open(path).convert('RGB')).astype(int)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    m = (g > 70) & (g > r * 1.5) & (g > b * 1.25)          # felt green
    cols = np.where(m.sum(0) > m.shape[0] * 0.08)[0]; rows = np.where(m.sum(1) > m.shape[1] * 0.08)[0]
    return [int(cols[0]), int(rows[0]), int(cols[-1] - cols[0]), int(rows[-1] - rows[0])]
for n in ('nlhe-mid', 'plo-mid', 'stud-mid', 'razz-mid', 'badugi-mid'):
    subprocess.run(['cp', f'{cap}/{n}.png', f'{pub}/{n}.png'], check=True)
    out['felt'][n] = felt(f'{cap}/{n}.png')
json.dump(out, open(os.path.join(here, '..', 'src', 'footage.json'), 'w'), indent=1)
print(json.dumps(out, indent=1))
