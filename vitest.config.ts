import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["engine/test/**/*.test.ts", "test/**/*.test.ts"] } });
