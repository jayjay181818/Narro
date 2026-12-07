# Demo video

Tellry's demo video, made with [Remotion](https://www.remotion.dev) from captures of the real
extension. It is silent (no audio track at all): big captions on screen explain each step.

About 36 seconds at 1920×1080, 30 fps:

1. Title: the icon, "Tellry", "Hear any page".
2. An article in a browser; the cursor clicks Tellry's toolbar button, the popup opens and
   **Read this page** starts reading. The highlight moves sentence by sentence, with the on-page
   player at the bottom.
3. Voices: the settings' engine cards (cloud voices with your own key; in-browser voices such as
   Kokoro) and the popup's voice picker.
4. Speed: the popup's 1.5× preset, and the page's player showing the new speed.
5. **Start from…**: pick a sentence with the mouse and reading starts there.
6. End card: "Free and open source" and github.com/jayjay181818/Tellry.

It writes, in `docs/`, what the README and the landing page use: `demo.mp4` (H.264, no audio,
`+faststart`), `demo-poster.jpg` (the landing page's poster) and `demo-readme.jpg` (the README's
picture, with a play button, linking to the video on the landing page).

## Render

From the repository root, once:

```sh
npm --prefix store-assets/remotion ci
```

then

```sh
npm run video
```

Needs `ffmpeg`. Remotion downloads its own headless Chrome the first time it renders (set
`REMOTION_BROWSER` to use another Chrome). It takes under a minute. To preview and adjust the timing
in Remotion Studio: `npm --prefix store-assets/remotion run studio`.

## Footage

`public/shots/` holds the captures the video is made of: PNGs at 2x and `shots.json`, the positions
of the buttons the cursor clicks. They come from the real extension, so re-capture them when its
look changes:

```sh
npm run build
CHROME_FOR_TESTING=/path/to/chrome-for-testing npm run video:capture -- [profile folder]
```

`scripts/capture-demo.mjs` loads `dist/` into Chrome for Testing (branded Chrome can't load an
unpacked extension), serves the synthetic article in `capture/article.html` from loopback, and has
Kokoro read it with the sound muted. Kokoro downloads its model (~90 MB, from Hugging Face) the first
time; pass a profile folder to keep it between runs. Then render again.

The scene timings are in `src/scenes.jsx`; the cursor and highlights use `shots.json`, so a
re-capture moves them with the page.

## Licences

- [Inter](https://github.com/rsms/inter): SIL Open Font License 1.1 (`public/fonts/Inter-OFL.txt`).
- Remotion is not MIT: under the [Remotion License](https://github.com/remotion-dev/remotion/blob/main/LICENSE.md)
  it is free for individuals, organisations of up to 3 people and non-profits; larger companies
  need a Company License. It is used only to make this video and is not part of the extension.
- The article is original text written for the demo; the site and its address
  (`riverside.example`) are made up.
