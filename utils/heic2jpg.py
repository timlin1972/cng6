#!/usr/bin/env python3
"""HEIC/HEIF → JPEG 縮圖(相簿用)。

    heic2jpg.py <輸入> <輸出.jpg> <px> <cover|fit>

- cover: 短邊縮到 px(列表的方格會再裁切); fit: 長邊不超過 px
- 用 pillow-heif(內建新版 libheif): Debian 12 的 libheif 1.15 讀不了新款 iPhone 的照片
  (Too many auxiliary image references)。安裝:
      python3 -m venv ~/.local/share/cng6/heif
      ~/.local/share/cng6/heif/bin/pip install pillow-heif
- 方向: pillow-heif 會套用 HEIF 的旋轉/翻轉, 輸出的 JPEG 不帶 EXIF, 不會被再轉一次
"""

import sys

import pillow_heif
from PIL import Image


def main() -> int:
    if len(sys.argv) != 5 or sys.argv[4] not in ("cover", "fit"):
        print(__doc__.strip().splitlines()[2].strip(), file=sys.stderr)
        return 2
    src, dst, px, mode = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
    pillow_heif.register_heif_opener()
    with Image.open(src) as im:
        im = im.convert("RGB")
        w, h = im.size
        scale = px / min(w, h) if mode == "cover" else px / max(w, h)
        if scale < 1:
            im = im.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
        im.save(dst, "JPEG", quality=85 if mode == "fit" else 80, optimize=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
