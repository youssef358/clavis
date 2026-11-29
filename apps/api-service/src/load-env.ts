import { config as loadDotenv } from "dotenv";
import { resolve } from "node:path";
import { REPO_ROOT } from "./paths.js";

/** Loads the repo-root .env into process.env. Already-set vars always win. */
export function loadEnv(): void {
  loadDotenv({ path: resolve(REPO_ROOT, ".env"), override: false });
}
