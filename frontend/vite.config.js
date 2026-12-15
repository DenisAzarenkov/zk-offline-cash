import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      manifest: {
        name: "Offline ZK Cash",
        short_name: "ZK Cash",
        description:
          "Anonymous Chaumian offline cash protocol with Groth16 WASM proving, Web of Trust, and QR transfers",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#090b10",
        theme_color: "#090b10",
        icons: [
          {
            src: "/icon.svg",
            sizes: "any",
            type: "image/svg+xml",
            purpose: "any maskable",
          },
        ],
      },
      workbox: {
        maximumFileSizeToCacheInBytes: 25 * 1024 * 1024,
        globPatterns: ["**/*.{js,css,html,ico,png,svg,wasm,zkey,json}"],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
      },
    }),
  ],
  server: {
    port: 5173,
    host: "127.0.0.1",
  },
});
