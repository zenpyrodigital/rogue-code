"""Turn assets/logo.png into src/logo-data.ts. Needs Pillow. Run: python3 scripts/make-logo.py"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

SIZE = 26  # pixels; two rows of pixels make one row of text
KEYS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
root = Path(__file__).resolve().parent.parent
img = Image.open(root / 'assets/logo.png').convert('RGBA')
# The picture has a white background: clear it from the corners in, plus the pale rim left by smoothing.
mask = img.convert('RGB')
for corner in [(0, 0), (img.width - 1, 0), (0, img.height - 1), (img.width - 1, img.height - 1), (img.width // 2, 0)]:
    ImageDraw.floodfill(mask, corner, (0, 255, 0), thresh=60)
alpha = Image.new('L', img.size)
alpha.putdata([0 if p == (0, 255, 0) else 255 for p in mask.getdata()])
img.putalpha(alpha.filter(ImageFilter.MinFilter(7)))
box = img.getchannel('A').getbbox()
img = img.crop(box)
side = max(img.size)
square = Image.new('RGBA', (side, side))
square.paste(img, ((side - img.width) // 2, side - img.height))
small = square.convert('RGBa').resize((SIZE, SIZE), Image.Resampling.BOX).convert('RGBA')
solid = small.convert('RGB').quantize(40, dither=Image.Dither.NONE)
flat = solid.getpalette()
used, rows = {}, []
for y in range(SIZE):
    row = ''
    for x in range(SIZE):
        if small.getpixel((x, y))[3] < 128:
            row += '.'
            continue
        i = solid.getpixel((x, y))
        used.setdefault(i, KEYS[len(used)])
        row += used[i]
    rows.append(row)
colors = ', '.join(f"{k}: '#{flat[i*3]:02x}{flat[i*3+1]:02x}{flat[i*3+2]:02x}'" for i, k in used.items())
(root / 'src/logo-data.ts').write_text(
    '// Made by scripts/make-logo.py from assets/logo.png. Do not edit.\n'
    f'export const LOGO_COLORS: Record<string, string> = {{ {colors} }};\n'
    'export const LOGO = [\n' + ''.join(f"  '{r}',\n" for r in rows) + '];\n')
