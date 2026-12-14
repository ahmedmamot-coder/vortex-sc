import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Vendored, minified third-party bundles served as-is (React, Lucide, MediaPipe pose).
    // Linting them produced every one of the 30 errors `npm run lint` reported — none of them
    // in code anyone here wrote or can change.
    "public/assets/**",
    "public/stroke-lab/vendor/**",
  ]),
]);

export default eslintConfig;
