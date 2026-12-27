# Third-party notices

This project is released under the MIT License (see `LICENSE`). The following
third-party work is included or adapted in this repository.

## MiraiHub — local uskey signing algorithm

- Project: MiraiHub
- License: MIT
- Copyright: Copyright (c) 2026 HanHan666666
- Adapted file: `src/marvis/local-uskey.mjs` and its shared crypto primitives in
  `src/marvis/uskey-crypto.mjs`
- Reference used for porting: `src/marvis/local-uskey.mjs` in
  [facron2004/magpie-marvis](https://github.com/facron2004/magpie-marvis), a
  JavaScript port of MiraiHub's uskey signing algorithm.

Only the pure-JavaScript device-ticket (`uskey`) signing algorithm and its
constants were adapted. The integration into this plugin's fingerprint modes,
qimei36 resolution, diagnostics, and request protocol is this project's own
work. The official 524-character TLV layout in `src/marvis/official-uskey.mjs`
was reverse-engineered from this project's own client captures; no vendor
source code or binaries are included.

The MiraiHub MIT license text follows:

```text
MIT License

Copyright (c) 2026 HanHan666666

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## unclecode/modelprint — probe set

- Project: [unclecode/modelprint](https://github.com/unclecode/modelprint) 0.8.0
- License: MIT (full text in `scripts/modelprint/LICENSE`)
- Copyright: Copyright (c) 2026 Unclecode (Hossein Tohidi)
- Included files: `scripts/modelprint/probes/` and `scripts/modelprint/VERSION`;
  the local harness scripts under `scripts/modelprint-*.mjs` are adapted from the
  same project's probe contract (see `scripts/modelprint-fingerprint-method.md`).

Only the probe definitions and the harness adaptation are included. The
fingerprint method notes, local measurements, and the request-throttling
(`--delay`) / risk-abort additions are this project's own work.
