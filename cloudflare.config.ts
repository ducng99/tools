import { defineConfig } from "@cloudflare/config";

export default defineConfig({
    worker: {
        name: "web-tools",
        compatibilityDate: "2026-09-08",
        assets: {
            notFoundHandling: "single-page-application",
        },
    },
});
