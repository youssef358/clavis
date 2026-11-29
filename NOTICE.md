# Notice

Clavis is licensed under the [MIT License](LICENSE).

## The Clavis name and logo

The licence covers the code, not the Clavis name or its logo (`apps/web-app/public/brand/` and
`.github/logo.png`). You may run, change and share the code under the licence, but please give a
fork that you run or publish another name and logo, so no one takes it for this project.

## Fonts

The web-app's fonts are not in this repository. `next/font/google` downloads them when the
web-app is built and serves them from the app itself, so a built web-app, and its Docker image,
contains them:

- **Instrument Serif**, copyright The Instrument Serif Project Authors, under the
  [SIL Open Font License 1.1](https://openfontlicense.org);
- **Geist** and **Geist Mono**, by Vercel, under the
  [SIL Open Font License 1.1](https://openfontlicense.org).

Each font's copyright notice and licence are at
[github.com/Instrument/instrument-serif](https://github.com/Instrument/instrument-serif) and
[github.com/vercel/geist-font](https://github.com/vercel/geist-font).

## Dependencies

Clavis's npm dependencies keep their own licences, listed in each package's `package.json` under
`node_modules` once installed.
