import { optionalEnv } from "./env.js";

export const MIN_SALESNAV_CHUNK_COOLDOWN_MS = 15 * 60 * 1000;
const configuredCooldownMs = Number(
  optionalEnv(
    "FOLLOWER_SALESNAV_CHUNK_COOLDOWN_MS",
    String(MIN_SALESNAV_CHUNK_COOLDOWN_MS),
  ),
);

export const SALESNAV_CHUNK_COOLDOWN_MS =
  Number.isFinite(configuredCooldownMs) &&
  configuredCooldownMs >= MIN_SALESNAV_CHUNK_COOLDOWN_MS
    ? Math.floor(configuredCooldownMs)
    : MIN_SALESNAV_CHUNK_COOLDOWN_MS;

export function shouldPaceSalesNavChunk({ attempt, chunkIndex }) {
  return Number(chunkIndex) > 0 || Number(attempt) > 1;
}
