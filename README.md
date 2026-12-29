# DWG View

A DWG viewer for Safari on iPhone. It is a static web app with no backend: drawings are read
and drawn on the device and never uploaded. Add it to the Home Screen and it works offline.

- Open `.dwg` files from the Files app
- Pinch zoom, pan, double-tap zoom, fit to drawing
- Layer list with on/off switches and search
- Measure between two points, snapping to end points, with a magnifier on touch-and-hold
- Dark and light backgrounds

Needs iOS 16 or newer.

## How it works

`src/parse.js` reads the file with [@mlightcad/libredwg-web](https://github.com/mlightcad/libredwg-web)
in a Web Worker, guarding every entity so one bad object cannot stop the drawing. `src/flatten.js`
expands blocks, hatches, dimensions and text into flat primitives, and `src/renderer.js` paints them
on a canvas. The library's `dwg_to_svg` is not used.

## Develop

    npm ci
    npm test
    npm run build     # output in dist/

Pushing to `main` deploys to GitHub Pages. In the repository's **Settings → Pages**, set
**Source** to **GitHub Actions** once.

## Limits

- Model space only. Paper-space layouts are shown only when model space is empty.
- 3D solids, regions, helices and proxy objects are not drawn. Embedded pictures show as outlines.
- External references are separate files and are not loaded.
- Fonts are substituted with the phone's own, so text widths differ slightly from AutoCAD.

## Licence

GPL-3.0-or-later, because it includes GNU LibreDWG. See `LICENSE`.
