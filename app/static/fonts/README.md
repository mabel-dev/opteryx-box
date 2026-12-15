Self-hosted fonts for Opteryx

Place WOFF2 font files in this directory using the filenames referenced by
`static/css/style.css`'s @font-face rules. Recommended filenames (used in CSS):

- space-grotesk-400.woff2
- space-grotesk-600.woff2
- ibm-plex-sans-400.woff2
- ibm-plex-sans-500.woff2
- jetbrains-mono-400.woff2
- jetbrains-mono-700.woff2

Where to obtain the fonts:
- JetBrains Mono: https://www.jetbrains.com/lp/mono/ (download WOFF2 or convert)
- IBM Plex Sans: https://github.com/IBM/plex (releases include WOFF2)
- Space Grotesk: https://github.com/weiweihuanghuang/space-grotesk or Google Fonts

Notes:
- WOFF2 is preferred for modern browsers. Optionally add WOFF fallbacks.
- Keep filenames exactly as above or update `static/css/style.css` to match.
- After adding files, clear browser cache to ensure new fonts are fetched.
