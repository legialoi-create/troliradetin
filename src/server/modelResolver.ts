import fs from "fs";
import os from "os";
import path from "path";
import type { GoogleGenAI } from "@google/genai";

// Free-tier prioritized fallback order: Gemini 4 Hydrogen -> 3.8 -> 3.7 -> 3.1
export const DEFAULT_CANDIDATE_MODELS: string[] = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.1-flash-lite",
];

// Automatically re-discover latest free-tier models every 5 days
export const MODEL_REFRESH_INTERVAL_DAYS = 5;
export const MODEL_REFRESH_INTERVAL_MS = MODEL_REFRESH_INTERVAL_DAYS * 24 * 60 * 60 * 1000;

const CACHE_FILE_PATH = path.join(os.tmpdir(), "themis_gemini_models_cache.json");

interface ModelCacheState {
  models: string[];
  excludedPaidModels: string[];
  lastRefreshedAt: number;
  source: "api-discovery" | "default";
}

let memoryCache: ModelCacheState | null = null;
let inFlightDiscovery: Promise<ModelCacheState> | null = null;
let schedulerStarted = false;

// Non-text / specialized / experimental modalities excluded from text/JSON generation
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

// Strictly exclude paid-only / Pro / Deep-Reasoning model tiers
const PAID_MODEL_PATTERNS = [
  "carbon",
  "neon",
  "argon",
  "-pro",
  "ultra",
  "paid",
  "gemini-3-pro",
  "gemini-4-pro",
  "gemini-4-carbon",
  "gemini-4-neon",
  "gemini-4-argon",
  "nano-banana",
  "lyria",
  "genie",
  "omni",
];

function readDiskCache(): ModelCacheState | null {
  try {
    if (!fs.existsSync(CACHE_FILE_PATH)) return null;
    const raw = fs.readFileSync(CACHE_FILE_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<ModelCacheState>;
    if (
      parsed &&
      Array.isArray(parsed.models) &&
      parsed.models.length > 0 &&
      typeof parsed.lastRefreshedAt === "number"
    ) {
      return {
        models: parsed.models,
        excludedPaidModels: Array.isArray(parsed.excludedPaidModels)
          ? parsed.excludedPaidModels
          : [],
        lastRefreshedAt: parsed.lastRefreshedAt,
        source: parsed.source === "api-discovery" ? "api-discovery" : "default",
      };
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
 * Checks whether an API error indicates that a model requires a paid billing tier
 * or has 0 free-tier quota on the current API key.
 */
export function isPaidOnlyModelError(errorMessage: string): boolean {
  const lower = (errorMessage || "").toLowerCase();
  return (
    lower.includes("billing") ||
    lower.includes("paid") ||
    lower.includes("payment_required") ||
    lower.includes("free_tier") ||
    lower.includes("free tier") ||
    lower.includes("limit: 0") ||
    lower.includes("quota exceeded for metric") && lower.includes("free") ||
    lower.includes("requires a paid") ||
    lower.includes("only available on paid") ||
    lower.includes("permission_denied") ||
    lower.includes("402") ||
    lower.includes("403")
  );
}

/**
 * Parses numeric version (major, minor) and quality tier from a Gemini model ID.
 * Returns null if the model is paid-only, deprecated, or unsuitable for fast text/JSON generation.
 */
function scoreFreeCandidateModel(
  rawName: string,
  supportedActions?: string[],
  displayName?: string,
  description?: string
): number | null {
  const id = rawName.replace(/^models\//, "").trim().toLowerCase();
  if (!id.startsWith("gemini-")) return null;

  // Skip generic aliases like gemini-flash-latest during ranking; we rank concrete versions first
  if (id.endsWith("-latest")) return null;

  // Must support generateContent if supportedActions metadata is present
  if (Array.isArray(supportedActions) && supportedActions.length > 0) {
    if (!supportedActions.includes("generateContent")) return null;
  }

  // Strictly block paid-only tiers and specialized/non-text models
  for (const paidPat of PAID_MODEL_PATTERNS) {
    if (id.includes(paidPat)) return null;
  }
  for (const kw of EXCLUDED_KEYWORDS) {
    if (id.includes(kw)) return null;
  }

  // Check metadata text for paid-only indicators
  const metaText = `${displayName || ""} ${description || ""}`.toLowerCase();
  if (
    metaText.includes("paid only") ||
    metaText.includes("paid tier only") ||
    metaText.includes("requires billing") ||
    metaText.includes("requires a paid")
  ) {
    return null;
  }

  // Parse major.minor version, e.g., gemini-4-hydrogen -> (4, 0), gemini-4.5-helium -> (4, 5), gemini-3.8-flash -> (3, 8)
  const verMatch = id.match(/^gemini-(\d+)(?:\.(\d+))?-/);
  if (!verMatch) return null;

  const major = parseInt(verMatch[1], 10);
  const minor = verMatch[2] ? parseInt(verMatch[2], 10) : 0;

  // Strictly block legacy/deprecated versions (< 3.0)
  if (major < 3) return null;

  const isHydrogen = id.includes("hydrogen");
  const isFlash = id.includes("flash");
  const isLite = id.includes("lite") || id.includes("mini") || id.includes("nano");

  // For Gemini 3.x: restrict strictly to known free Flash / Flash-Lite lines.
  // For Gemini 4+: allow Hydrogen, Flash, Lite AND any newly introduced text codenames
  // (e.g., helium, lithium, spark, swift, etc.). If a new codename turns out to be paid-only
  // at runtime, executeGeminiJsonWithRetry automatically blacklists it for the 5-day cycle.
  if (major === 3 && !isHydrogen && !isFlash) {
    return null;
  }

  // Tier priority within the same version:
  // Hydrogen > standard Flash / new 4+ codename > Lite/Mini/Nano; stable > preview > dated snapshot
  let tierScore = 0;
  if (isHydrogen) tierScore += 30;
  else if (isFlash && !isLite) tierScore += 26;
  else if (major >= 4 && !isLite) tierScore += 24; // Future free-tier Gemini 4+/5+ with a new codename
  else tierScore += 12;

  const isPreview = id.includes("preview");
  const hasDateSuffix = /-\d{2}-\d{2,4}$|-\d{3}$/.test(id);
  if (!isPreview && !hasDateSuffix) tierScore += 5;
  else if (!hasDateSuffix) tierScore += 2;

  // Higher major, then higher minor, then higher tierScore
  return major * 10000 + minor * 100 + tierScore;
}

/**
 * Discovers currently available free-tier Gemini models from the API and ranks them newest-first,
 * excluding all paid-only models and keeping DEFAULT_CANDIDATE_MODELS as guaranteed fallback.
 */
async function discoverLatestFreeModels(ai: GoogleGenAI): Promise<ModelCacheState> {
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
      const score = scoreFreeCandidateModel(
        name,
        model?.supportedActions,
        model?.displayName,
        model?.description
      );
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

  // Sort discovered free-tier models descending by version & tier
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

  const finalModels = merged.slice(0, 8);
  const state: ModelCacheState = {
    models: finalModels,
    excludedPaidModels: [],
    lastRefreshedAt: Date.now(),
    source: discovered.length > 0 ? "api-discovery" : "default",
  };

  memoryCache = state;
  writeDiskCache(state);

  console.log(
    `[Gemini Auto-Discovery] Đã cập nhật danh sách miễn phí mới nhất (${state.source}, tự làm mới sau ${MODEL_REFRESH_INTERVAL_DAYS} ngày): ${finalModels.join(" -> ")}`
  );

  return state;
}

/**
 * Dynamically removes a model from the active cache for the current 5-day cycle
 * if Google API reports it as paid-only / billing-required / unavailable on free tier.
 */
export function excludePaidOrBlockedModel(modelId: string, reason?: string): void {
  const cleanId = modelId.replace(/^models\//, "").trim();
  const current = memoryCache || readDiskCache() || {
    models: [...DEFAULT_CANDIDATE_MODELS],
    excludedPaidModels: [],
    lastRefreshedAt: Date.now(),
    source: "default" as const,
  };

  const excludedSet = new Set(current.excludedPaidModels || []);
  excludedSet.add(cleanId);

  const filteredModels = current.models.filter((m) => !excludedSet.has(m));
  // Always keep at least one safe fallback
  const nextModels =
    filteredModels.length > 0
      ? filteredModels
      : DEFAULT_CANDIDATE_MODELS.filter((m) => !excludedSet.has(m));

  const updated: ModelCacheState = {
    ...current,
    models: nextModels.length > 0 ? nextModels : [...DEFAULT_CANDIDATE_MODELS],
    excludedPaidModels: Array.from(excludedSet),
  };

  memoryCache = updated;
  writeDiskCache(updated);
  console.log(
    `[Gemini Auto-Discovery] Đã tự động loại bỏ model trả phí/không khả dụng "${cleanId}"${reason ? ` (${reason.slice(0, 80)})` : ""}. Danh sách hiện tại: ${updated.models.join(" -> ")}`
  );
}

/**
 * Returns the active prioritized list of free-tier Gemini models.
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
    inFlightDiscovery = discoverLatestFreeModels(ai).finally(() => {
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
    excludedPaidModels: current?.excludedPaidModels || [],
    freeTierOnly: true,
    source: current?.source || "default",
    refreshIntervalDays: MODEL_REFRESH_INTERVAL_DAYS,
    lastRefreshedAt: lastRefreshedAt ? new Date(lastRefreshedAt).toISOString() : null,
    nextRefreshAt: lastRefreshedAt
      ? new Date(lastRefreshedAt + MODEL_REFRESH_INTERVAL_MS).toISOString()
      : null,
  };
}
