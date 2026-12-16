# Presentation assets

Every asset is versioned here, hand-written or produced by the scripts in `tools/`, and loads from the repository: no external image service, no runtime dependency, nothing installed.

```
docs/assets/
  branding/        logo.svg · logo-mark.svg · app-icon.png · hero-dark.svg · hero-dark.png · hero-light.svg · social-preview.svg · social-preview.png · COPYRIGHT.md
  architecture/    system-architecture.svg · agent-lifecycle.svg · engineering-workflow.svg
  screenshots/     overview · agents · tasks · activity · knowledge · memory · reports · integrations · settings (PNG)
  tools/           redact-screenshot.swift · render-svg.swift · svg-to-png.mjs · check-presentation.mjs
```

## Visual identity (Branding v2)

The mark is a hierarchy of agents: a lavender diamond at the root, two subordinate nodes in platinum and one operational node in green, joined by a stem that shades from lavender to green, on a graphite app tile that stays dark on every background. The name is never baked into the logo; the hero banners carry the wordmark as SVG text in the font stack `Inter, -apple-system, Segoe UI, Arial`, which is what GitHub renders inside an `<img>`.

| Token | Hex | Use |
|---|---|---|
| Obsidian | `#101016` → `#22212E` | The tile gradient; banner backgrounds `#101017` → `#171421` |
| Graphite stroke | `#605876` | Tile edge |
| Intelligence Lavender | `#E0D4FF` → `#9572E9` | The diamond gradient; subtitle `#C1A9FF` on dark, `#6550A5` on light |
| Platinum | `#F5F4F8` | Wordmark on dark; the two subordinate nodes (`#F0EDF7`) |
| Operational Green | `#A6F5C1` | The operational node and the end of the stem |
| Muted text | `#B1ADBF` on dark, `#555363` on light | Tagline |

Diagrams and screenshots predate v2 and keep the v1 accent (`#A99CE8`, `#8EB9A0`), which sits inside the same lavender and green families.

- `logo.svg`: 512 × 512, the mark on its tile, works from 32 px up. `logo-mark.svg`: the same mark without the tile. `app-icon.png`: 1024 × 1024 raster of the tile.
- `hero-dark.svg` and `hero-light.svg`: 1600 × 460, the source banners.
- `hero-dark.png`: 2400 × 690 (1.5 ×), 713 KB, the banner the README shows. It is a standard Markdown image so that it renders everywhere. GitHub Mobile ignores `<picture>` and `prefers-color-scheme` and showed no banner; a single dark banner reads well on both GitHub themes because it is a self-contained card with rounded, transparent corners. The PNG is exported from `hero-dark.svg` with the Inter font the design specifies; it carries no metadata chunks.
- `social-preview.svg` → `social-preview.png`: 1280 × 640, the GitHub social preview size.

The v2 assets are versioned as designed; the rendering script below only checks them at display size. The name and visual identity are not licensed with the code: see `branding/COPYRIGHT.md` and `../../TRADEMARKS.md`.

## Diagrams

The three architecture diagrams are self-contained dark cards, so they read the same on GitHub's light and dark themes. Every statement in them was checked against the v1.0.0 implementation; the source modules are named at the bottom of each diagram. Mermaid versions of the two main views live in the README for readers who prefer text.

## Screenshots

Eight are real captures of the panel inside Claude Desktop from the host acceptance of the v1.0 release candidates, cropped to the panel and downscaled to 1200 px. Project names and roots were replaced in place by neutral labels with `tools/redact-screenshot.swift` (macOS Vision finds the text; the replacement is drawn in the matching font and weight). The originals are not in the repository.

`knowledge.png` is a synthetic example: the real panel and server rendered in headless Chrome through the official MCP Apps host bridge, at device scale factor 2, over a generated graph of a fictional project. Details and alternative text: [../SHOWCASE.md](../SHOWCASE.md).

## Reproducing

Both tools run with the Swift toolchain of Xcode Command Line Tools and AppKit; nothing else is required.

```sh
# Rasterise an SVG (the social preview, or a check at display size)
swift docs/assets/tools/render-svg.swift docs/assets/branding/social-preview.svg docs/assets/branding/social-preview.png 1280 640

# Redact and crop a screenshot (private original → versioned output)
swift docs/assets/tools/redact-screenshot.swift in.png docs/assets/screenshots/overview.png \
  --crop 0,92,1416,1850 --width 1200 --replace "Private Name=Alpha"
```

To export the README banner again, with Google Chrome installed and the Inter variable font (SIL Open Font License) downloaded for the render only:

```sh
node docs/assets/tools/svg-to-png.mjs docs/assets/branding/hero-dark.svg docs/assets/branding/hero-dark.png 1.5 Inter.woff2
```

The script runs Chrome headless with a temporary profile and no background downloads, and deletes the profile afterwards. Its output is identical, pixel for pixel, to the committed PNG.

`redact-screenshot.swift --list` prints the recognised lines, to choose needles; `|mono`, `|sans` and `|line:text` suffixes pick the font family and restrict a replacement to one line.

## Checks

`node docs/assets/tools/check-presentation.mjs` validates the presentation layer: SVG well-formedness, every link and image path in the README, the showcase and the docs index, alternative text on every image, Mermaid block shape, asset sizes, and a privacy scan of the presentation files. Set `PRESENTATION_DENYLIST` to a file outside the repository, one term per line, to also refuse terms that must never be published (for example the names of private projects on the capture machine).
