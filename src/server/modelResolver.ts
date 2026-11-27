import fs from "fs";
import os from "os";
import path from "path";
import type { GoogleGenAI } from "@google/genai";

// Fallback priority order: Gemini 4 Hydrogen -> 3.8 -> 3.7 -> 3.1
export const DEFAULT_CANDIDATE_MODELS: string[] = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.1-flash-lite",
];

// Automatically re-discover latest models every 5 days
export const MODEL_REFRESH_INTERVAL_DAYS = 5;
export const MODEL_REFRESH_INTERVAL_MS = MODEL_REFRESH_INTERVAL_DAYS * 24 * 60 * 60 * 1000;

const CACHE_FILE_PATH = path.join(os.tmpdir(), "themis_gemini_models_cache.json");

interface ModelCacheState {
  models: string[];
  lastRefreshedAt: number;
  source: "api-discovery" | "default";
}

let memoryCache: ModelCacheState | null = null;
let inFlightDiscovery: Promise<ModelCacheState> | null = null;
let schedulerStarted = false;

const EXCLUDED_KEYWORDS = [
  "image",
  "imagen",
  "veo",
  "omni",
  "live",
  "audio",
  "tts",
  "transcribe",
  "translate",
  "embedding",
  "robotics",
  "computer-use",
  "deep-research",
  "decision",
  "genie",
  "lyria",
  "banana",
  "aqa",
  "learnlm",
  "thinking",
  "-exp",
  "experimental",
];

// Deprecated or paid-only pro tiers that shouldn't displace the automatic Flash/Hydrogen fast track
const EXCLUDED_TIERS = ["carbon", "neon", "argon", "-pro", "ultra"];

function readDiskCache(): ModelCacheState | null {
  try {
    if (!fs.existsSync(CACHE_FILE_PATH)) return null;
    const raw = fs.readFileSync(CACHE_FILE_PATH, "utf8");
    const parsed = JSON.parse(raw) as ModelCacheState;
    if (
      parsed &&
      Array.isArray(parsed.models) &&
      parsed.models.length > 0 &&
      typeof parsed.lastRefreshedAt === "number"
    ) {
      return parsed;
    }
  } catch {
    // Ignore unreadable cache
  }
  return null;
}

function writeDiskCache(state: ModelCacheState): void {
  try {
    fs.writeFileSync(CACHE_FILE_PATH, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // Ignore disk write failure on read-only environments
  }
}

function isCacheFresh(state: ModelCacheState | null): state is ModelCacheState {
  if (!state) return false;
  return Date.now() - state.lastRefreshedAt < MODEL_REFRESH_INTERVAL_MS;
}

/**
 * Parses numeric version (major, minor) and quality tier from a Gemini model ID.
 * Returns null if the model is unsuitable for fast text/JSON generation.
 */
function scoreCandidateModel(rawName: string, supportedActions?: string[]): number | null {
  const id = rawName.replace(/^models\//, "").trim().toLowerCase();
  if (!id.startsWith("gemini-")) return null;

  // Skip generic aliases like gemini-flash-latest during ranking; we rank concrete versions first
  if (id.endsWith("-latest")) return null;

  // Must support generateContent if supportedActions metadata is present
  if (Array.isArray(supportedActions) && supportedActions.length > 0) {
    if (!supportedActions.includes("generateContent")) return null;
  }

  // Exclude non-text / specialized / deprecated models
  for (const kw of EXCLUDED_KEYWORDS) {
    if (id.includes(kw)) return null;
  }
  for (const tier of EXCLUDED_TIERS) {
    if (id.includes(tier)) return null;
  }

  // Only consider Flash / Hydrogen general text generation family
  const isHydrogen = id.includes("hydrogen");
  const isFlash = id.includes("flash");
  if (!isHydrogen && !isFlash) return null;

  // Parse major.minor version, e.g., gemini-4-hydrogen -> (4, 0), gemini-4.5-flash -> (4, 5), gemini-3.8-flash -> (3, 8)
  const verMatch = id.match(/^gemini-(\d+)(?:\.(\d+))?-/);
  if (!verMatch) return null;

  const major = parseInt(verMatch[1], 10);
  const minor = verMatch[2] ? parseInt(verMatch[2], 10) : 0;

  // Strictly block legacy/deprecated versions (< 3.0)
  if (major < 3) return null;

  // Tier priority within the same version:
  // Hydrogen > standard Flash > Lite; stable > preview > dated snapshot
  let tierScore = 0;
  if (isHydrogen) tierScore += 30;
  else if (isFlash && !id.includes("lite")) tierScore += 20;
  else tierScore += 10;

  const isPreview = id.includes("preview");
  const hasDateSuffix = /-\d{2}-\d{2,4}$|-\d{3}$/.test(id);
  if (!isPreview && !hasDateSuffix) tierScore += 5;
  else if (!hasDateSuffix) tierScore += 2;

  // Higher major, then higher minor, then higher tierScore
  return major * 10000 + minor * 100 + tierScore;
}

/**
 * Discovers currently available Gemini models from the API and ranks them newest-first,
 * keeping DEFAULT_CANDIDATE_MODELS as a guaranteed fallback tail.
 */
async function discoverLatestModels(ai: GoogleGenAI): Promise<ModelCacheState> {
  const discovered: Array<{ id: string; score: number }> = [];

  try {
    const pagerPromise = ai.models.list({ config: { pageSize: 100 } });
    // Guard with a 5s timeout so API discovery never stalls user requests
    const pager = await Promise.race([
      pagerPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Model discovery timeout")), 5000)
      ),
    ]);

    let count = 0;
    for await (const model of pager) {
      count++;
      if (count > 200) break;
      const name = model?.name || "";
      const score = scoreCandidateModel(name, model?.supportedActions);
      if (score !== null) {
        discovered.push({
          id: name.replace(/^models\//, "").trim(),
          score,
        });
      }
    }
  } catch (err: any) {
    console.log(
      `[Gemini Auto-Discovery] Không thể quét danh sách model mới (${err?.message || "unknown"}), giữ danh sách mặc định.`
    );
  }

  // Sort discovered models descending by version & tier
  discovered.sort((a, b) => b.score - a.score);

  // Merge top discovered models with DEFAULT_CANDIDATE_MODELS (deduplicated, preserving order)
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const item of discovered) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item.id);
    }
    if (merged.length >= 6) break;
  }

  for (const fallback of DEFAULT_CANDIDATE_MODELS) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      merged.push(fallback);
    }
  }

  const finalModels = merged.slice(0, 6);
  const state: ModelCacheState = {
    models: finalModels,
    lastRefreshedAt: Date.now(),
    source: discovered.length > 0 ? "api-discovery" : "default",
  };

  memoryCache = state;
  writeDiskCache(state);

  console.log(
    `[Gemini Auto-Discovery] Đã cập nhật danh sách ưu tiên (${state.source}, tự làm mới sau ${MODEL_REFRESH_INTERVAL_DAYS} ngày): ${finalModels.join(" -> ")}`
  );

  return state;
}

/**
 * Returns the active prioritized list of Gemini models.
 * Automatically refreshes from Google AI every 5 days without manual intervention.
 */
export async function getActiveCandidateModels(
  ai: GoogleGenAI,
  forceRefresh = false
): Promise<string[]> {
  if (!forceRefresh) {
    if (isCacheFresh(memoryCache)) {
      return memoryCache.models;
    }

    const disk = readDiskCache();
    if (isCacheFresh(disk)) {
      memoryCache = disk;
      return disk.models;
    }
  }

  if (!inFlightDiscovery) {
    inFlightDiscovery = discoverLatestModels(ai).finally(() => {
      inFlightDiscovery = null;
    });
  }

  const state = await inFlightDiscovery;
  return state.models;
}

/**
 * Starts the automatic 5-day background refresh schedule (for persistent Node server runtimes).
 */
export function startAutomaticModelRefreshScheduler(getClient: () => GoogleGenAI): void {
  if (schedulerStarted) return;
  schedulerStarted = true;

  const runRefresh = async (force: boolean) => {
    if (!process.env.GEMINI_API_KEY) return;
    try {
      const ai = getClient();
      await getActiveCandidateModels(ai, force);
    } catch (err: any) {
      console.log(`[Gemini Auto-Discovery] Bỏ qua lượt quét định kỳ: ${err?.message || "unknown"}`);
    }
  };

  // Initial check shortly after startup (respects existing 5-day cache)
  const initialTimer = setTimeout(() => {
    void runRefresh(false);
  }, 1500);
  if (typeof initialTimer.unref === "function") initialTimer.unref();

  // Automatic periodic refresh every 5 days
  const periodicTimer = setInterval(() => {
    void runRefresh(true);
  }, MODEL_REFRESH_INTERVAL_MS);
  if (typeof periodicTimer.unref === "function") periodicTimer.unref();
}

/**
 * Returns current resolver status metadata for server diagnostics (/api/health).
 */
export function getModelResolverStatus() {
  const current = memoryCache || readDiskCache();
  const lastRefreshedAt = current?.lastRefreshedAt || null;
  return {
    candidateModels: current?.models || DEFAULT_CANDIDATE_MODELS,
    source: current?.source || "default",
    refreshIntervalDays: MODEL_REFRESH_INTERVAL_DAYS,
    lastRefreshedAt: lastRefreshedAt ? new Date(lastRefreshedAt).toISOString() : null,
    nextRefreshAt: lastRefreshedAt
      ? new Date(lastRefreshedAt + MODEL_REFRESH_INTERVAL_MS).toISOString()
      : null,
  };
}
