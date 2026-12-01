# Solomon Rise & Care brand kit

The full guide is `index.html` (live at https://aaronpace7913.github.io/srca/brand/) and `SRC-brand-guide.pdf`.

## The idea

The logo is a stylised **sea hibiscus** (*Hibiscus tiliaceus*), which sources describe as the national flower of the Solomon Islands. It has yellow petals and a crimson centre. The colours echo the yellow, blue and green of the national flag without using the flag itself. SR&C should confirm the flower choice with local staff.

## Files

| Folder | What's inside |
| --- | --- |
| `logo/svg/` | Scalable vector logos: full and icon, each in colour, black and white, plus the app-icon tile |
| `logo/png/` | Transparent PNGs at web, app-icon and favicon sizes (16–1024 px; full logo 794 and 1588 px wide) |
| `logo/pdf/` | Vector PDFs for printers |
| `source/srca-logo-full-EDITABLE.svg` | Editable master with live text (install Lora + Source Sans 3 first) |
| `source/make_logo.py` | Regenerates every logo from the same geometry and colours |
| `../favicon.ico`, `../icon-192.png`, `../icon-512.png`, `../apple-touch-icon.png` | Site and app icons |

## Quick reference

- **Colours:** Lagoon blue `#0B4F6C` · Hibiscus heart `#8A1C2B` · Sea hibiscus yellow `#F2B21C` (never for text on white) · Leaf green `#2F6B3A` · Coral sand `#FBF6EC` · Ink `#1F2A30`
- **Fonts (free, Google Fonts, SIL OFL):** Lora for headings and the wordmark; Source Sans 3 for body text.
- **Minimum size:** full logo 120 px / 30 mm wide; icon 16 px / 8 mm.

## Rebuild the logos

```bash
pip install fonttools brotli
python3 source/make_logo.py <folder with lora-latin-700-normal.woff2 and source-sans-3-latin-700-normal.woff2> out/
```

## Ownership

Made for Solomon Rise & Care. All rights, including copyright, are transferred to SR&C. SR&C may use, change and license them freely, with no fee or credit required. The fonts keep their own SIL Open Font License. SR&C should keep a short signed assignment letter on file (this note isn't legal advice).
