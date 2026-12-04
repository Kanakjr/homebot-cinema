// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline", in a web browser: starts the download worker. Its own module because `import.meta` (webpack's worker
// syntax) only exists in ES modules, and the rest of the plugin is CommonJS (tests load it without webpack).

export function spawnWorker() {
    return new Worker(new URL('./worker.js', import.meta.url));
}
