# Third-Party Notices

Montral itself is licensed under the MIT License (see [LICENSE](LICENSE)).

## Source Identity & Provenance

Montral is maintained as a unified Montral codebase under `apps/`, `packages/`, `docker/`, `scripts/`, and `terraform-provider-montral/` (verified by `scripts/verify_sources.py`). Where open-source libraries are linked or bundled, their respective licenses and copyright obligations remain intact below.

## Note on Optional Image Prebuilds (`sharp` / `libvips`)

The web workspace depends on `sharp` (`Apache-2.0`), whose optional platform-specific prebuilt native binaries (`@img/sharp-*`, `@img/sharp-libvips-*`) carry `Apache-2.0 AND LGPL-3.0-or-later` / `LGPL-3.0-or-later` notices for bundled `libvips` native artifacts.

## JavaScript / TypeScript Dependencies (583 locked entries)

| Package | Version | License |
| --- | --- | --- |
| `@astrojs/astro2tsx` | `0.1.2` | MIT |
| `@astrojs/check` | `0.9.10` | MIT |
| `@astrojs/cloudflare` | `14.3.4` | MIT |
| `@astrojs/compiler-binding` | `0.5.3` | MIT |
| `@astrojs/compiler-binding-android-arm64` | `0.5.3` | See package registry / pnpm-lock.yaml metadata |
| `@astrojs/compiler-binding-darwin-arm64` | `0.5.3` | See package registry / pnpm-lock.yaml metadata |
| `@astrojs/compiler-binding-darwin-x64` | `0.5.3` | See package registry / pnpm-lock.yaml metadata |
| `@astrojs/compiler-binding-linux-arm64-gnu` | `0.5.3` | See package registry / pnpm-lock.yaml metadata |
| `@astrojs/compiler-binding-linux-arm64-musl` | `0.5.3` | See package registry / pnpm-lock.yaml metadata |
| `@astrojs/compiler-binding-linux-x64-gnu` | `0.5.3` | See package registry / pnpm-lock.yaml metadata |
| `@astrojs/compiler-binding-linux-x64-musl` | `0.5.3` | See package registry / pnpm-lock.yaml metadata |
| `@astrojs/compiler-binding-wasm32-wasi` | `0.5.3` | See package registry / pnpm-lock.yaml metadata |
| `@astrojs/compiler-binding-win32-arm64-msvc` | `0.5.3` | See package registry / pnpm-lock.yaml metadata |
| `@astrojs/compiler-binding-win32-x64-msvc` | `0.5.3` | MIT |
| `@astrojs/compiler-rs` | `0.5.3` | MIT |
| `@astrojs/internal-helpers` | `0.12.0` | MIT |
| `@astrojs/internal-helpers` | `0.13.2` | MIT |
| `@astrojs/language-server` | `2.17.2` | MIT |
| `@astrojs/markdown-satteri` | `0.4.10` | MIT |
| `@astrojs/node` | `11.1.13` | MIT |
| `@astrojs/prism` | `4.1.2` | MIT |
| `@astrojs/react` | `7.0.1` | MIT |
| `@astrojs/runtime` | `0.1.1` | MIT |
| `@astrojs/telemetry` | `3.4.2` | MIT |
| `@astrojs/underscore-redirects` | `1.0.4` | MIT |
| `@astrojs/vite-plugin-astro` | `0.1.3` | MIT |
| `@astrojs/yaml2ts` | `0.2.4` | MIT |
| `@axe-core/playwright` | `4.14.0` | MPL-2.0 |
| `@babel/helper-string-parser` | `7.29.7` | MIT |
| `@babel/helper-validator-identifier` | `7.29.7` | MIT |
| `@babel/parser` | `7.29.9` | MIT |
| `@babel/types` | `7.29.8` | MIT |
| `@better-auth/api-key` | `1.7.7` | MIT |
| `@better-auth/core` | `1.7.7` | MIT |
| `@better-auth/drizzle-adapter` | `1.7.7` | MIT |
| `@better-auth/kysely-adapter` | `1.7.7` | MIT |
| `@better-auth/memory-adapter` | `1.7.7` | MIT |
| `@better-auth/mongo-adapter` | `1.7.7` | MIT |
| `@better-auth/oauth-provider` | `1.7.7` | MIT |
| `@better-auth/prisma-adapter` | `1.7.7` | MIT |
| `@better-auth/telemetry` | `1.7.7` | MIT |
| `@better-auth/utils` | `0.4.2` | MIT |
| `@better-auth/utils` | `0.5.0` | MIT |
| `@better-fetch/fetch` | `1.3.2` | MIT |
| `@bruits/satteri-android-arm64` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-darwin-arm64` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-darwin-x64` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-freebsd-x64` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-linux-arm64-gnu` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-linux-arm64-musl` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-linux-x64-gnu` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-linux-x64-musl` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-wasm32-wasi` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-win32-arm64-msvc` | `0.11.7` | See package registry / pnpm-lock.yaml metadata |
| `@bruits/satteri-win32-x64-msvc` | `0.11.7` | MIT |
| `@capsizecss/unpack` | `4.0.1` | MIT |
| `@clack/core` | `1.5.1` | MIT |
| `@clack/prompts` | `1.8.1` | MIT |
| `@cloudflare/kv-asset-handler` | `0.5.0` | MIT OR Apache-2.0 |
| `@cloudflare/unenv-preset` | `2.16.2` | MIT OR Apache-2.0 |
| `@cloudflare/vite-plugin` | `1.63.1` | MIT |
| `@cloudflare/workerd-darwin-64` | `1.20261006.1` | See package registry / pnpm-lock.yaml metadata |
| `@cloudflare/workerd-darwin-arm64` | `1.20261006.1` | See package registry / pnpm-lock.yaml metadata |
| `@cloudflare/workerd-linux-64` | `1.20261006.1` | See package registry / pnpm-lock.yaml metadata |
| `@cloudflare/workerd-linux-arm64` | `1.20261006.1` | See package registry / pnpm-lock.yaml metadata |
| `@cloudflare/workerd-windows-64` | `1.20261006.1` | Apache-2.0 |
| `@cloudflare/workers-types` | `5.20261010.1` | MIT OR Apache-2.0 |
| `@cspotcode/source-map-support` | `0.8.1` | MIT |
| `@drizzle-team/brocli` | `0.10.2` | Apache-2.0 |
| `@emmetio/abbreviation` | `2.3.3` | MIT |
| `@emmetio/css-abbreviation` | `2.1.8` | MIT |
| `@emmetio/css-parser` | `0.4.1` | MIT |
| `@emmetio/html-matcher` | `1.3.0` | ISC |
| `@emmetio/scanner` | `1.0.4` | MIT |
| `@emmetio/stream-reader` | `2.2.0` | MIT |
| `@emmetio/stream-reader-utils` | `0.1.0` | MIT |
| `@emnapi/core` | `1.11.1` | See package registry / pnpm-lock.yaml metadata |
| `@emnapi/core` | `1.11.3` | MIT |
| `@emnapi/core` | `2.0.0-beta.2` | See package registry / pnpm-lock.yaml metadata |
| `@emnapi/runtime` | `1.11.1` | MIT |
| `@emnapi/runtime` | `1.11.3` | See package registry / pnpm-lock.yaml metadata |
| `@emnapi/runtime` | `2.0.0-beta.2` | See package registry / pnpm-lock.yaml metadata |
| `@emnapi/wasi-threads` | `1.2.2` | See package registry / pnpm-lock.yaml metadata |
| `@emnapi/wasi-threads` | `1.2.3` | MIT |
| `@emnapi/wasi-threads` | `2.2.0` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild-kit/core-utils` | `3.3.2` | MIT |
| `@esbuild-kit/esm-loader` | `2.6.5` | MIT |
| `@esbuild/aix-ppc64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/aix-ppc64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/android-arm` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/android-arm` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/android-arm64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/android-arm64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/android-x64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/android-x64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/darwin-arm64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/darwin-arm64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/darwin-x64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/darwin-x64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/freebsd-arm64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/freebsd-arm64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/freebsd-x64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/freebsd-x64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-arm` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-arm` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-arm64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-arm64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-ia32` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-ia32` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-loong64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-loong64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-mips64el` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-mips64el` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-ppc64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-ppc64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-riscv64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-riscv64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-s390x` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-s390x` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-x64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/linux-x64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/netbsd-arm64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/netbsd-arm64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/netbsd-x64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/netbsd-x64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/openbsd-arm64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/openbsd-arm64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/openbsd-x64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/openbsd-x64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/openharmony-arm64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/openharmony-arm64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/sunos-x64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/sunos-x64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/win32-arm64` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/win32-arm64` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/win32-ia32` | `0.25.12` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/win32-ia32` | `0.28.2` | See package registry / pnpm-lock.yaml metadata |
| `@esbuild/win32-x64` | `0.25.12` | MIT |
| `@esbuild/win32-x64` | `0.28.2` | MIT |
| `@hono/node-server` | `2.1.8` | MIT |
| `@hono/zod-validator` | `0.9.1` | MIT |
| `@img/colour` | `1.1.0` | MIT |
| `@img/sharp-darwin-arm64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-darwin-x64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-freebsd-wasm32` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-libvips-darwin-arm64` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-libvips-darwin-x64` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-libvips-linux-arm` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-libvips-linux-arm64` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-libvips-linux-ppc64` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-libvips-linux-riscv64` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-libvips-linux-s390x` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-libvips-linux-x64` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-libvips-linuxmusl-arm64` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-libvips-linuxmusl-x64` | `1.3.4` | LGPL-3.0-or-later |
| `@img/sharp-linux-arm` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-linux-arm64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-linux-ppc64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-linux-riscv64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-linux-s390x` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-linux-x64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-linuxmusl-arm64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-linuxmusl-x64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-wasm32` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-webcontainers-wasm32` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-win32-arm64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-win32-ia32` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@img/sharp-win32-x64` | `0.35.5` | Apache-2.0 AND LGPL-3.0-or-later |
| `@jridgewell/resolve-uri` | `3.1.2` | MIT |
| `@jridgewell/sourcemap-codec` | `1.6.0` | MIT |
| `@jridgewell/trace-mapping` | `0.3.31` | MIT |
| `@jridgewell/trace-mapping` | `0.3.9` | MIT |
| `@napi-rs/wasm-runtime` | `1.2.4` | MIT |
| `@napi-rs/wasm-runtime` | `1.2.6` | See package registry / pnpm-lock.yaml metadata |
| `@napi-rs/wasm-runtime` | `1.2.7` | See package registry / pnpm-lock.yaml metadata |
| `@noble/ciphers` | `2.4.0` | MIT |
| `@noble/hashes` | `2.4.0` | MIT |
| `@opentelemetry/semantic-conventions` | `1.43.0` | Apache-2.0 |
| `@oslojs/encoding` | `1.1.0` | MIT |
| `@oxc-project/types` | `0.153.0` | MIT |
| `@oxc-project/types` | `0.156.0` | MIT |
| `@playwright/test` | `1.64.1` | Apache-2.0 |
| `@polka/url` | `1.0.0-next.29` | MIT |
| `@poppinss/colors` | `4.1.6` | MIT |
| `@poppinss/dumper` | `0.6.5` | MIT |
| `@poppinss/exception` | `1.2.3` | MIT |
| `@rolldown/binding-android-arm-eabi` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-android-arm-eabi` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-android-arm64` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-android-arm64` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-darwin-arm64` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-darwin-arm64` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-darwin-x64` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-darwin-x64` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-freebsd-x64` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-freebsd-x64` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-arm-gnueabihf` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-arm-gnueabihf` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-arm64-gnu` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-arm64-gnu` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-arm64-musl` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-arm64-musl` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-ppc64-gnu` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-ppc64-gnu` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-s390x-gnu` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-s390x-gnu` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-x64-gnu` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-x64-gnu` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-x64-musl` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-linux-x64-musl` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-openharmony-arm64` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-openharmony-arm64` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-wasm32-wasi` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-win32-arm64-msvc` | `1.2.13` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-win32-arm64-msvc` | `1.2.19` | See package registry / pnpm-lock.yaml metadata |
| `@rolldown/binding-win32-x64-msvc` | `1.2.13` | MIT |
| `@rolldown/binding-win32-x64-msvc` | `1.2.19` | MIT |
| `@rolldown/pluginutils` | `1.0.1` | MIT |
| `@shikijs/core` | `4.5.0` | MIT |
| `@shikijs/core` | `4.6.0` | MIT |
| `@shikijs/engine-javascript` | `4.5.0` | MIT |
| `@shikijs/engine-javascript` | `4.6.0` | MIT |
| `@shikijs/engine-oniguruma` | `4.5.0` | MIT |
| `@shikijs/engine-oniguruma` | `4.6.0` | MIT |
| `@shikijs/langs` | `4.5.0` | MIT |
| `@shikijs/langs` | `4.6.0` | MIT |
| `@shikijs/primitive` | `4.5.0` | MIT |
| `@shikijs/primitive` | `4.6.0` | MIT |
| `@shikijs/themes` | `4.5.0` | MIT |
| `@shikijs/themes` | `4.6.0` | MIT |
| `@shikijs/types` | `4.5.0` | MIT |
| `@shikijs/types` | `4.6.0` | MIT |
| `@shikijs/vscode-textmate` | `10.0.2` | MIT |
| `@shikijs/vscode-textmate` | `10.1.0` | MIT |
| `@sindresorhus/is` | `7.2.0` | MIT |
| `@speed-highlight/core` | `1.2.24` | CC0-1.0 |
| `@standard-schema/spec` | `1.1.0` | MIT |
| `@tybys/wasm-util` | `0.10.4` | MIT |
| `@types/chai` | `5.2.3` | MIT |
| `@types/deep-eql` | `4.0.2` | MIT |
| `@types/estree` | `1.0.9` | MIT |
| `@types/estree-jsx` | `1.0.5` | MIT |
| `@types/hast` | `3.0.5` | MIT |
| `@types/mdast` | `4.0.4` | MIT |
| `@types/nlcst` | `2.0.3` | MIT |
| `@types/node` | `22.20.5` | MIT |
| `@types/nodemailer` | `8.0.2` | MIT |
| `@types/qrcode` | `1.5.6` | MIT |
| `@types/react` | `19.3.0` | MIT |
| `@types/react-dom` | `19.3.0` | MIT |
| `@types/unist` | `3.0.3` | MIT |
| `@types/ws` | `8.18.2` | MIT |
| `@ungap/structured-clone` | `1.4.0` | ISC |
| `@vitejs/plugin-react` | `6.1.2` | MIT |
| `@vitest/mocker` | `5.0.3` | MIT |
| `@vitest/spy` | `5.0.3` | MIT |
| `@volar/kit` | `2.4.28` | MIT |
| `@volar/language-core` | `2.4.28` | MIT |
| `@volar/language-server` | `2.4.28` | MIT |
| `@volar/language-service` | `2.4.28` | MIT |
| `@volar/source-map` | `2.4.28` | MIT |
| `@volar/typescript` | `2.4.28` | MIT |
| `@vscode/emmet-helper` | `2.11.0` | MIT |
| `@vscode/l10n` | `0.0.18` | MIT |
| `ajv` | `8.20.0` | MIT |
| `ajv-draft-04` | `1.0.0` | MIT |
| `ajv-i18n` | `4.2.0` | MIT |
| `am-i-vibing` | `0.5.0` | MIT |
| `ansi-regex` | `5.0.1` | MIT |
| `ansi-regex` | `6.4.0` | MIT |
| `ansi-styles` | `4.3.0` | MIT |
| `ansi-styles` | `6.2.3` | MIT |
| `anymatch` | `3.1.3` | ISC |
| `aria-query` | `5.3.2` | Apache-2.0 |
| `assertion-error` | `2.0.1` | MIT |
| `astro` | `7.4.12` | MIT |
| `axe-core` | `4.14.0` | MPL-2.0 |
| `axobject-query` | `4.1.0` | Apache-2.0 |
| `bail` | `2.0.2` | MIT |
| `better-auth` | `1.7.7` | MIT |
| `better-call` | `1.4.0` | MIT |
| `blake3-wasm` | `2.1.5` | MIT |
| `boolbase` | `1.0.0` | ISC |
| `buffer-from` | `1.1.2` | MIT |
| `camelcase` | `5.3.1` | MIT |
| `ccount` | `2.0.1` | MIT |
| `chai` | `6.3.0` | MIT |
| `character-entities-html4` | `2.1.0` | MIT |
| `character-entities-legacy` | `3.0.0` | MIT |
| `chokidar` | `4.0.3` | MIT |
| `chokidar` | `5.0.0` | MIT |
| `ci-info` | `4.4.0` | MIT |
| `cliui` | `6.0.0` | ISC |
| `cliui` | `9.0.1` | ISC |
| `clsx` | `2.1.1` | MIT |
| `color-convert` | `2.0.1` | MIT |
| `color-name` | `1.1.4` | MIT |
| `comma-separated-tokens` | `2.0.3` | MIT |
| `commander` | `11.1.0` | MIT |
| `common-ancestor-path` | `2.0.0` | BlueOak-1.0.0 |
| `cookie` | `1.1.1` | MIT |
| `cookie` | `2.0.2` | MIT |
| `cookie-es` | `1.2.3` | MIT |
| `crossws` | `0.3.5` | MIT |
| `css-select` | `6.0.0` | BSD-2-Clause |
| `css-tree` | `2.2.1` | MIT |
| `css-tree` | `3.2.1` | MIT |
| `css-what` | `7.0.0` | BSD-2-Clause |
| `csso` | `5.0.5` | MIT |
| `csstype` | `3.2.3` | MIT |
| `debug` | `4.4.3` | MIT |
| `decamelize` | `1.2.0` | MIT |
| `defu` | `6.1.7` | MIT |
| `depd` | `2.0.0` | MIT |
| `dequal` | `2.0.3` | MIT |
| `destr` | `2.0.5` | MIT |
| `detect-libc` | `2.1.2` | Apache-2.0 |
| `devalue` | `5.9.4` | MIT |
| `devalue` | `6.0.3` | MIT |
| `devlop` | `1.1.0` | MIT |
| `diff` | `9.0.0` | BSD-3-Clause |
| `dijkstrajs` | `1.0.3` | MIT |
| `dom-serializer` | `2.0.0` | MIT |
| `domelementtype` | `2.3.0` | BSD-2-Clause |
| `domhandler` | `5.0.3` | BSD-2-Clause |
| `domutils` | `3.2.2` | BSD-2-Clause |
| `drizzle-kit` | `0.31.11` | MIT |
| `drizzle-orm` | `0.45.4` | Apache-2.0 |
| `dset` | `3.1.4` | MIT |
| `ee-first` | `1.1.1` | MIT |
| `emmet` | `2.4.11` | MIT |
| `emoji-regex` | `10.6.0` | MIT |
| `emoji-regex` | `8.0.0` | MIT |
| `encodeurl` | `2.0.0` | MIT |
| `entities` | `4.5.0` | BSD-2-Clause |
| `error-stack-parser-es` | `1.0.5` | MIT |
| `es-module-lexer` | `2.3.2` | MIT |
| `es-module-lexer` | `3.0.4` | MIT |
| `esbuild` | `0.25.12` | MIT |
| `esbuild` | `0.28.2` | MIT |
| `escalade` | `3.2.0` | MIT |
| `escape-html` | `1.0.3` | MIT |
| `estree-walker` | `3.0.3` | MIT |
| `etag` | `1.8.1` | MIT |
| `expect-type` | `1.4.0` | Apache-2.0 |
| `extend` | `3.0.2` | MIT |
| `fast-deep-equal` | `3.1.3` | MIT |
| `fast-string-truncated-width` | `3.0.3` | MIT |
| `fast-string-width` | `3.0.2` | MIT |
| `fast-uri` | `3.1.9` | BSD-3-Clause |
| `fast-wrap-ansi` | `0.2.2` | MIT |
| `fdir` | `6.5.0` | MIT |
| `find-up` | `4.1.0` | MIT |
| `flattie` | `1.1.1` | MIT |
| `fnv1a-64` | `0.1.2` | MIT |
| `fontace` | `0.4.1` | MIT |
| `fontkitten` | `1.0.3` | MIT |
| `fresh` | `2.0.0` | MIT |
| `fsevents` | `2.3.3` | See package registry / pnpm-lock.yaml metadata |
| `get-caller-file` | `2.0.5` | ISC |
| `get-east-asian-width` | `1.7.0` | MIT |
| `get-tsconfig` | `4.14.3` | MIT |
| `get-tsconfig` | `5.0.0-beta.6` | MIT |
| `github-slugger` | `2.0.0` | ISC |
| `h3` | `1.15.11` | MIT |
| `hast-util-to-html` | `9.0.5` | MIT |
| `hast-util-to-html` | `9.0.6` | MIT |
| `hast-util-whitespace` | `3.0.0` | MIT |
| `hono` | `4.13.18` | MIT |
| `html-escaper` | `3.0.3` | MIT |
| `html-void-elements` | `3.0.0` | MIT |
| `http-cache-semantics` | `4.3.0` | BSD-2-Clause |
| `http-errors` | `2.0.1` | MIT |
| `inherits` | `2.0.4` | ISC |
| `iron-webcrypto` | `1.2.1` | MIT |
| `is-docker` | `4.0.0` | MIT |
| `is-fullwidth-code-point` | `3.0.0` | MIT |
| `is-plain-obj` | `4.1.0` | MIT |
| `jose` | `6.2.12` | MIT |
| `json-schema-traverse` | `1.0.0` | MIT |
| `jsonc-parser` | `2.3.1` | MIT |
| `jsonc-parser` | `3.3.1` | MIT |
| `kleur` | `4.1.5` | MIT |
| `kysely` | `0.29.6` | MIT |
| `lightningcss` | `1.33.0` | MPL-2.0 |
| `lightningcss-android-arm64` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-darwin-arm64` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-darwin-x64` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-freebsd-x64` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-linux-arm-gnueabihf` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-linux-arm64-gnu` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-linux-arm64-musl` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-linux-x64-gnu` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-linux-x64-musl` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-win32-arm64-msvc` | `1.33.0` | See package registry / pnpm-lock.yaml metadata |
| `lightningcss-win32-x64-msvc` | `1.33.0` | MPL-2.0 |
| `locate-path` | `5.0.0` | MIT |
| `lru-cache` | `11.5.3` | BlueOak-1.0.0 |
| `magic-string` | `1.4.3` | MIT |
| `magic-string` | `1.4.5` | MIT |
| `magicast` | `0.5.5` | MIT |
| `mdast-util-to-hast` | `13.2.1` | MIT |
| `mdn-data` | `2.0.28` | CC0-1.0 |
| `mdn-data` | `2.27.1` | CC0-1.0 |
| `micromark-util-character` | `2.1.1` | MIT |
| `micromark-util-encode` | `2.0.1` | MIT |
| `micromark-util-sanitize-uri` | `2.0.1` | MIT |
| `micromark-util-symbol` | `2.0.1` | MIT |
| `micromark-util-types` | `2.0.3` | MIT |
| `mime-db` | `1.54.0` | MIT |
| `mime-types` | `3.0.2` | MIT |
| `miniflare` | `5.20261006.1-alpha` | MIT |
| `mri` | `1.2.0` | MIT |
| `mrmime` | `2.0.1` | MIT |
| `ms` | `2.1.3` | MIT |
| `muggle-string` | `0.4.1` | MIT |
| `nanoid` | `3.3.20` | MIT |
| `nanostores` | `1.5.5` | MIT |
| `neotraverse` | `1.0.1` | MIT |
| `nlcst-to-string` | `4.0.0` | MIT |
| `node-fetch-native` | `1.6.7` | MIT |
| `node-mock-http` | `1.0.5` | MIT |
| `nodemailer` | `10.5.0` | MIT-0 |
| `normalize-path` | `3.0.0` | MIT |
| `nth-check` | `2.1.1` | BSD-2-Clause |
| `obug` | `2.2.1` | MIT |
| `obug` | `3.0.0` | MIT |
| `ofetch` | `1.5.1` | MIT |
| `on-finished` | `2.4.1` | MIT |
| `oniguruma-parser` | `0.12.2` | MIT |
| `oniguruma-to-es` | `4.3.6` | MIT |
| `p-limit` | `2.3.0` | MIT |
| `p-limit` | `7.3.3` | MIT |
| `p-locate` | `4.1.0` | MIT |
| `p-queue` | `10.0.0` | MIT |
| `p-try` | `2.2.0` | MIT |
| `package-manager-detector` | `1.9.0` | MIT |
| `path-browserify` | `1.0.1` | MIT |
| `path-exists` | `4.0.0` | MIT |
| `path-to-regexp` | `6.3.0` | MIT |
| `pathe` | `2.0.3` | MIT |
| `piccolore` | `0.1.3` | ISC |
| `picocolors` | `1.1.1` | ISC |
| `picomatch` | `2.3.2` | MIT |
| `picomatch` | `4.0.7` | MIT |
| `playwright` | `1.64.1` | Apache-2.0 |
| `playwright-core` | `1.64.1` | Apache-2.0 |
| `pngjs` | `5.0.0` | MIT |
| `postcss` | `8.5.29` | MIT |
| `postcss` | `8.5.33` | MIT |
| `postgres` | `3.4.9` | Unlicense |
| `prettier` | `3.9.9` | MIT |
| `prismjs` | `1.30.0` | MIT |
| `process-ancestry` | `0.1.0` | MIT |
| `property-information` | `7.2.0` | MIT |
| `qrcode` | `1.5.4` | MIT |
| `radix3` | `1.1.2` | MIT |
| `range-parser` | `1.3.0` | MIT |
| `react` | `19.3.0` | MIT |
| `react-dom` | `19.3.0` | MIT |
| `readdirp` | `4.1.2` | MIT |
| `readdirp` | `5.1.1` | MIT |
| `regex` | `6.1.0` | MIT |
| `regex-recursion` | `6.0.2` | MIT |
| `regex-utilities` | `2.3.0` | MIT |
| `request-light` | `0.5.8` | MIT |
| `request-light` | `0.7.0` | MIT |
| `require-directory` | `2.1.1` | MIT |
| `require-from-string` | `2.0.2` | MIT |
| `require-main-filename` | `2.0.0` | ISC |
| `resolve-pkg-maps` | `1.0.0` | MIT |
| `retext-smartypants` | `6.2.0` | MIT |
| `rolldown` | `1.2.13` | MIT |
| `rolldown` | `1.2.19` | MIT |
| `rou3` | `0.9.2` | MIT |
| `satteri` | `0.11.7` | MIT |
| `sax` | `1.6.1` | BlueOak-1.0.0 |
| `scheduler` | `0.28.0` | MIT |
| `semver` | `7.8.5` | ISC |
| `send` | `1.2.1` | MIT |
| `server-destroy` | `1.0.1` | ISC |
| `set-blocking` | `2.0.0` | ISC |
| `set-cookie-parser` | `3.1.3` | MIT |
| `setprototypeof` | `1.2.0` | ISC |
| `sharp` | `0.35.5` | Apache-2.0 |
| `shiki` | `4.5.0` | MIT |
| `shiki` | `4.6.0` | MIT |
| `sirv` | `3.0.2` | MIT |
| `sisteransi` | `1.0.5` | MIT |
| `smol-toml` | `1.9.1` | BSD-3-Clause |
| `source-map` | `0.6.1` | BSD-3-Clause |
| `source-map-js` | `1.2.2` | BSD-3-Clause |
| `source-map-support` | `0.5.21` | MIT |
| `space-separated-tokens` | `2.0.2` | MIT |
| `statuses` | `2.0.2` | MIT |
| `std-env` | `4.3.0` | MIT |
| `string-width` | `4.2.3` | MIT |
| `string-width` | `7.2.0` | MIT |
| `string-width` | `8.3.0` | MIT |
| `stringify-entities` | `4.0.4` | MIT |
| `strip-ansi` | `6.0.1` | MIT |
| `strip-ansi` | `7.2.0` | MIT |
| `supports-color` | `10.2.2` | MIT |
| `svgo` | `4.1.0` | MIT |
| `tiny-inflate` | `1.0.3` | MIT |
| `tinybench` | `6.2.1` | MIT |
| `tinyclip` | `1.0.3` | MIT |
| `tinyexec` | `1.3.1` | MIT |
| `tinyglobby` | `0.2.17` | MIT |
| `tinyps` | `0.5.2` | MIT |
| `toidentifier` | `1.0.1` | MIT |
| `totalist` | `3.0.1` | MIT |
| `trim-lines` | `3.0.1` | MIT |
| `trough` | `2.2.0` | MIT |
| `tslib` | `2.8.1` | 0BSD |
| `tsx` | `4.23.15` | MIT |
| `typesafe-path` | `0.2.2` | MIT |
| `typescript` | `5.9.3` | Apache-2.0 |
| `typescript-auto-import-cache` | `0.3.6` | MIT |
| `ufo` | `1.6.4` | MIT |
| `ultrahtml` | `1.7.0` | MIT |
| `uncrypto` | `0.1.3` | MIT |
| `undici` | `7.30.1` | MIT |
| `undici` | `8.12.4` | MIT |
| `undici-types` | `6.21.0` | MIT |
| `unenv` | `2.0.0-rc.24` | MIT |
| `unified` | `11.0.5` | MIT |
| `unifont` | `1.0.3` | MIT |
| `unist-util-is` | `6.0.1` | MIT |
| `unist-util-position` | `5.0.0` | MIT |
| `unist-util-stringify-position` | `4.0.0` | MIT |
| `unist-util-visit` | `5.1.0` | MIT |
| `unist-util-visit-parents` | `6.0.2` | MIT |
| `unstorage` | `1.17.6` | MIT |
| `verkit` | `0.5.0` | MIT |
| `vfile` | `6.0.3` | MIT |
| `vfile-message` | `4.0.3` | MIT |
| `vite` | `8.3.4` | MIT |
| `vite` | `8.3.8` | MIT |
| `vitefu` | `1.1.3` | MIT |
| `vitest` | `5.0.3` | MIT |
| `volar-service-css` | `0.0.71` | MIT |
| `volar-service-emmet` | `0.0.71` | MIT |
| `volar-service-html` | `0.0.71` | MIT |
| `volar-service-prettier` | `0.0.71` | MIT |
| `volar-service-typescript` | `0.0.71` | MIT |
| `volar-service-typescript-twoslash-queries` | `0.0.71` | MIT |
| `volar-service-yaml` | `0.0.71` | MIT |
| `vscode-css-languageservice` | `6.3.10` | MIT |
| `vscode-html-languageservice` | `5.6.2` | MIT |
| `vscode-json-languageservice` | `4.1.8` | MIT |
| `vscode-jsonrpc` | `8.2.0` | MIT |
| `vscode-jsonrpc` | `9.0.3` | MIT |
| `vscode-languageserver` | `9.0.1` | MIT |
| `vscode-languageserver-protocol` | `3.17.5` | MIT |
| `vscode-languageserver-protocol` | `3.18.4` | MIT |
| `vscode-languageserver-textdocument` | `1.0.15` | MIT |
| `vscode-languageserver-types` | `3.17.5` | MIT |
| `vscode-languageserver-types` | `3.18.4` | MIT |
| `vscode-nls` | `5.2.0` | MIT |
| `vscode-uri` | `3.2.0` | MIT |
| `which-module` | `2.0.1` | ISC |
| `why-is-node-running` | `3.2.1` | MIT |
| `workerd` | `1.20261006.1` | Apache-2.0 |
| `wrangler` | `4.149.0` | MIT OR Apache-2.0 |
| `wrap-ansi` | `6.2.0` | MIT |
| `wrap-ansi` | `9.0.2` | MIT |
| `ws` | `8.23.0` | MIT |
| `xxhash-wasm` | `1.1.0` | MIT |
| `y18n` | `4.0.3` | ISC |
| `y18n` | `5.0.8` | ISC |
| `yaml` | `2.8.3` | ISC |
| `yaml` | `2.9.1` | ISC |
| `yaml-language-server` | `1.23.0` | MIT |
| `yargs` | `15.4.1` | MIT |
| `yargs` | `18.2.0` | MIT |
| `yargs-parser` | `18.1.3` | ISC |
| `yargs-parser` | `22.0.0` | ISC |
| `yocto-queue` | `1.2.2` | MIT |
| `youch` | `4.1.0-beta.10` | MIT |
| `youch-core` | `0.3.3` | MIT |
| `zod` | `4.6.7` | MIT |
| `zwitch` | `2.0.4` | MIT |

## Go Dependencies — `terraform-provider-montral` (54 modules)

| Module | Version |
| --- | --- |
| `github.com/agext/levenshtein` | `v1.2.3` |
| `github.com/apparentlymart/go-textseg/v15` | `v15.0.0` |
| `github.com/cloudflare/circl` | `v1.6.3` |
| `github.com/fatih/color` | `v1.18.0` |
| `github.com/golang/protobuf` | `v1.5.4` |
| `github.com/google/go-cmp` | `v0.7.0` |
| `github.com/hashicorp/errwrap` | `v1.1.0` |
| `github.com/hashicorp/go-checkpoint` | `v0.5.0` |
| `github.com/hashicorp/go-cleanhttp` | `v0.5.2` |
| `github.com/hashicorp/go-cty` | `v1.5.0` |
| `github.com/hashicorp/go-hclog` | `v1.6.3` |
| `github.com/hashicorp/go-multierror` | `v1.1.1` |
| `github.com/hashicorp/go-plugin` | `v1.7.0` |
| `github.com/hashicorp/go-retryablehttp` | `v0.7.8` |
| `github.com/hashicorp/go-uuid` | `v1.0.3` |
| `github.com/hashicorp/go-version` | `v1.9.0` |
| `github.com/hashicorp/hc-install` | `v0.9.4` |
| `github.com/hashicorp/hcl/v2` | `v2.24.0` |
| `github.com/hashicorp/logutils` | `v1.0.0` |
| `github.com/hashicorp/terraform-exec` | `v0.25.1` |
| `github.com/hashicorp/terraform-json` | `v0.27.2` |
| `github.com/hashicorp/terraform-plugin-framework` | `v1.19.0` |
| `github.com/hashicorp/terraform-plugin-framework-validators` | `v0.19.0` |
| `github.com/hashicorp/terraform-plugin-go` | `v0.31.0` |
| `github.com/hashicorp/terraform-plugin-log` | `v0.11.0` |
| `github.com/hashicorp/terraform-plugin-sdk/v2` | `v2.40.0` |
| `github.com/hashicorp/terraform-plugin-testing` | `v1.16.0` |
| `github.com/hashicorp/terraform-registry-address` | `v0.4.0` |
| `github.com/hashicorp/terraform-svchost` | `v0.2.1` |
| `github.com/hashicorp/yamux` | `v0.1.2` |
| `github.com/mattn/go-colorable` | `v0.1.14` |
| `github.com/mattn/go-isatty` | `v0.0.20` |
| `github.com/mitchellh/copystructure` | `v1.2.0` |
| `github.com/mitchellh/go-testing-interface` | `v1.14.1` |
| `github.com/mitchellh/go-wordwrap` | `v1.0.1` |
| `github.com/mitchellh/mapstructure` | `v1.5.0` |
| `github.com/mitchellh/reflectwalk` | `v1.0.2` |
| `github.com/oklog/run` | `v1.2.0` |
| `github.com/ProtonMail/go-crypto` | `v1.4.1` |
| `github.com/vmihailenco/msgpack` | `v4.0.4+incompatible` |
| `github.com/vmihailenco/msgpack/v5` | `v5.4.1` |
| `github.com/vmihailenco/tagparser/v2` | `v2.0.0` |
| `github.com/zclconf/go-cty` | `v1.18.1` |
| `golang.org/x/crypto` | `v0.58.0` |
| `golang.org/x/mod` | `v0.41.0` |
| `golang.org/x/net` | `v0.62.0` |
| `golang.org/x/sync` | `v0.24.0` |
| `golang.org/x/sys` | `v0.49.0` |
| `golang.org/x/text` | `v0.43.0` |
| `golang.org/x/tools` | `v0.51.0` |
| `google.golang.org/appengine` | `v1.6.8` |
| `google.golang.org/genproto/googleapis/rpc` | `v0.0.0-20260526163538-3dc84a4a5aaa` |
| `google.golang.org/grpc` | `v1.83.2` |
| `google.golang.org/protobuf` | `v1.36.11` |
