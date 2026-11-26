// ESLint 10 flat config (M0a). See docs/adr/0001-m0a-toolchain.md for the
// accepted coverage limitations (no eslint-config-next, React, import or
// jsx-a11y plugins in this milestone).
import { defineConfig, globalIgnores } from "eslint/config";
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import nextPlugin from "@next/eslint-plugin-next";
import reactHooks from "eslint-plugin-react-hooks";

export default defineConfig([
  globalIgnores([".next/", "next-env.d.ts"]),
  js.configs.recommended,
  tseslint.configs.recommended,
  nextPlugin.configs["core-web-vitals"],
  reactHooks.configs.flat.recommended,
]);
