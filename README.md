# DeepSeek Simple Electron Client

A simple Electron desktop wrapper for DeepSeek Harness (`dsh web`).
It reuses an already-running `dsh web` server on port 3080 if present,
otherwise it starts one via `npx @deepseek-ai/dsh web --no-open`.

## Run

```bash
npm install
npm start
```

## Build

```bash
npm run build
```

Build artifacts (AppImage / NSIS installer) are written to `dist/`.
