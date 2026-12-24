# Bundled fonts

- `LXGWWenKaiTC-Regular.ttf`: LXGW WenKai TC v1.530 (https://github.com/lxgw/LxgwWenkaiTC/releases/tag/v1.530),
  SHA-256 `6662480a3f95b4a90c80b189c679617a48adce3a505118a6af63ce5a482b83fa` (matches the release's published digest).
  SIL Open Font License 1.1, in `LXGWWenKaiTC-OFL.txt`. Used as the reader's built-in Kai font (R3b).
- `SourceHanSerifCN-Regular.otf`: Source Han Serif 2.003, the regular weight for China
  (https://github.com/adobe-fonts/source-han-serif, branch `release`, `SubsetOTF/CN/`),
  SHA-256 `3754ea669c530e2473354f8f6d9f79680a44d7e26ec7d00eeabee4a7e0753c5d` (of the file as downloaded).
  SIL Open Font License 1.1, in `SourceHanSerif-OFL.txt`. The reader's serif for Simplified text on iOS,
  which has no Chinese serif of its own; only the iOS app carries it (`src/serifAsset.ios.ts`). It covers
  all of GBK and Big5.
- `SourceHanSerifTW-Regular.otf`: Source Han Serif 2.003, the regular weight for Taiwan (same repository
  and branch, `SubsetOTF/TW/`), SHA-256 `45f730307894dbe594366ed022efee4f9c4dcc0f41dc5db87c9ef8b8c0588bde`
  (of the file as downloaded). Same licence, same file. The reader's serif for Traditional text on iOS, in
  Taiwan's character forms and with its centred punctuation; only the iOS app carries it. It covers all of
  Big5, but not most Simplified characters, nor Traditional forms outside Taiwan's standard (爲, 僞, 録):
  iOS sets what is missing in its own font.
