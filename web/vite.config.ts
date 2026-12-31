import { defineConfig } from "vitest/config";
import { singleFilePage } from "./build/singleFile.ts";

const page = (name: string): string => decodeURIComponent(new URL(name, import.meta.url).pathname);
const outDir = "../providers/physualizer/www";

export default defineConfig(({ mode }) =>
  mode === "page"
    ? {
        base: "./",
        publicDir: false,
        plugins: [singleFilePage()],
        build: {
          outDir,
          emptyOutDir: false,
          assetsInlineLimit: () => true,
          cssCodeSplit: false,
          modulePreload: false,
          rollupOptions: {
            input: { main: page("./index.html") },
            output: { codeSplitting: false },
          },
        },
      }
    : {
        base: "./",
        build: {
          outDir,
          emptyOutDir: true,
          rollupOptions: {
            input: {
              main: page("./index.html"),
              studio: page("./studio.html"),
            },
          },
        },
        test: {
          projects: [
            { extends: true, test: { name: "node", include: ["src/**/*.test.ts", "build/**/*.test.ts", "bench/**/*.test.ts"], exclude: ["src/**/*.dom.test.ts"] } },
            { extends: true, test: { name: "dom", include: ["src/**/*.dom.test.ts"], environment: "happy-dom" } },
          ],
        },
      },
);
