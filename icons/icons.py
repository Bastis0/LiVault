#!/usr/bin/env python3
"""Creates every icon of the web app, the clients and the website from LiVault_Icon.svg.

Run from anywhere: python3 icons/icons.py  (needs rsvg-convert, Pillow, fontTools and
app-desktop/node_modules). LiVault_Icon-*.png are the original exports and stay untouched.
"""
import io
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
TAURI = ROOT / 'app-desktop/src-tauri'
SVG = (ROOT / 'icons/LiVault_Icon.svg').read_text()
SMALL_UP_TO = 32  # px; below that the key needs thicker strokes to stay visible

DEFS = re.search(r'<defs>.*?</defs>', SVG, re.S).group(0)
TILE = re.search(r'<rect [^>]*/>', SVG).group(0)
LAYERS = re.search(r'</defs>\s*<rect [^>]*/>(.*)</svg>', SVG, re.S).group(1)
BOX = 'xmlns="http://www.w3.org/2000/svg" viewBox="95 540 404 404"'


def key_enlarged(layers):
    """The key is the last path; scaled around the middle of the top layer."""
    start = layers.rindex('<path')
    return (layers[:start] + '<g transform="translate(295 663) scale(1.14) translate(-300 -675)" '
            'stroke="#0d5334" stroke-width="4">' + layers[start:].strip() + '</g>')


FULL = f'<svg {BOX}>{DEFS}{TILE}{LAYERS}</svg>'
SMALL = f'<svg {BOX}>{DEFS}{TILE}{key_enlarged(LAYERS)}</svg>'
# Layers only, centred on Android's 108 dp canvas and inside its 66 dp safe zone.
FOREGROUND = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108">' + DEFS +
              '<g transform="translate(54 54) scale(.19) translate(-299.5 -727)">' + LAYERS + '</g></svg>')
ROUND = (f'<svg {BOX}>{DEFS}<circle cx="297" cy="742" r="196" fill="url(#tile)"/>'
         f'<g transform="translate(297 742) scale(.95) translate(-299.5 -727)">{LAYERS}</g></svg>')


def render(svg, width, height=None):
    png = subprocess.run(['rsvg-convert', '-w', str(width), '-h', str(height or width)],
                         input=svg.encode(), stdout=subprocess.PIPE, check=True).stdout
    return Image.open(io.BytesIO(png)).convert('RGBA')


def icon(size):
    return render(SMALL if size <= SMALL_UP_TO else FULL, size)


def save(image, *paths):
    for path in paths:
        (ROOT / path).parent.mkdir(parents=True, exist_ok=True)
        image.save(ROOT / path, optimize=True)


def save_ico(path, sizes):
    images = [icon(s) for s in sizes]
    images[-1].save(ROOT / path, sizes=[(s, s) for s in sizes], append_images=images[:-1])


def wordmark():
    """Icon and name, drawn as outlines so that no font has to be installed."""
    files = ROOT / 'app-desktop/node_modules/@fontsource-variable/instrument-sans/files'
    font = instantiateVariableFont(TTFont(files / 'instrument-sans-latin-wght-normal.woff2'), {'wght': 700})
    glyphs, names, scale, x, parts = font.getGlyphSet(), font.getBestCmap(), 122 / font['head'].unitsPerEm, 258, ''
    for char in 'LiVault':
        pen = SVGPathPen(glyphs)
        glyphs[names[ord(char)]].draw(pen)
        colour = '#2e8053' if char in 'Li' else '#14241d'
        parts += f'<path fill="{colour}" transform="translate({x:.2f} 161) scale({scale} {-scale})" d="{pen.getCommands()}"/>'
        x += glyphs[names[ord(char)]].width * scale
    inner = SVG[SVG.index('<defs>'):SVG.rindex('</svg>')]
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 676 236">'
            f'<svg x="4" y="4" width="228" height="228" viewBox="95 540 404 404">{inner}</svg>{parts}</svg>')


def main():
    save(render(FULL, 256), 'app/public/LiVault_Icon.png', 'app/public/favicon.png', 'Website/public/LiVault_Icon.png',
         'Website/public/favicon.png', 'LiVault_Icon.png')
    for path in ('app/public/favicon.ico', 'Website/public/favicon.ico'):
        save_ico(path, [16, 32, 48, 64])
    save(render(wordmark(), 676, 236), 'LiVault_Logo.png', 'Website/public/LiVault_Logo.png', 'app/public/logo.png')

    # The Tauri tool knows the platform files; small sizes are replaced by the version with the thicker key.
    with tempfile.TemporaryDirectory() as tmp:
        source, out = Path(tmp) / 'icon.png', Path(tmp) / 'out'
        render(FULL, 1024).save(source)
        subprocess.run(['npx', 'tauri', 'icon', str(source), '-o', str(out), '--ios-color', '#0b4a2f'],
                       cwd=ROOT / 'app-desktop', check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for old in (p for p in (TAURI / 'icons').rglob('*') if p.is_file() and 'android' not in p.parts[-3:]):
            shutil.copyfile(out / old.relative_to(TAURI / 'icons'), old)
    for path in (TAURI / 'icons').glob('*.png'):
        size = Image.open(path).width
        save(icon(size), path)
    save_ico(TAURI / 'icons/icon.ico', [16, 24, 32, 48, 64, 256])

    for folder in (TAURI / 'icons/android', TAURI / 'gen/android/app/src/main/res'):
        for density, factor in {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}.items():
            target = folder / f'mipmap-{density}'
            save(render(FULL, round(48 * factor)), target / 'ic_launcher.png')
            save(render(ROUND, round(48 * factor)), target / 'ic_launcher_round.png')
            save(render(FOREGROUND, round(108 * factor)), target / 'ic_launcher_foreground.png')


main()
