"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import type { FocusEvent, InputHTMLAttributes } from "react";
import { X, Settings, Play, Palette, Shield, HelpCircle, Loader2, FlaskConical, Volume2, Zap, GitBranch, Clock, Monitor, Dog } from "lucide-react";
import { playSound, setVolume } from "@/lib/sounds";
import { useTheme } from "@/components/ThemeProvider";
import { useTradeStore } from "../store/TradeStore";
import { useSharedAiSettings } from "@/lib/useSharedAiSettings";
import { useSharedWatchdogSettings } from "@/lib/useSharedWatchdogSettings";
import ScalpingWatchdogSection from "./ScalpingWatchdogSection";

const APP_VERSION = "1.1.0";

interface ClampedNumericFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> {
  value: number;
  onChange: (val: number) => void;
  min: number;
  max: number;
}

function ClampedNumericField({ value, onChange, min, max, ...props }: ClampedNumericFieldProps) {
  const [local, setLocal] = useState<string>(value != null ? String(value) : "");
  const [prevValue, setPrevValue] = useState<number>(value);

  if (value !== prevValue) {
    setPrevValue(value);
    setLocal(value != null ? String(value) : "");
  }

  return (
    <input
      {...props}
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      value={local}
      onChange={(e) => {
        const cleaned = e.target.value.replace(/\D/g, "");
        setLocal(cleaned);
        if (cleaned !== "") {
          const val = parseInt(cleaned, 10);
          if (!isNaN(val) && val >= min && val <= max) onChange(val);
        }
      }}
      onBlur={(e: FocusEvent<HTMLInputElement>) => {
        if (!e.target.value) {
          setLocal(String(min));
          onChange(min);
        } else {
          const val = parseInt(e.target.value, 10);
          const clamped = Math.min(max, Math.max(min, val));
          setLocal(String(clamped));
          onChange(clamped);
        }
      }}
    />
  );
}

const STRATEGY_URL = process.env.NEXT_PUBLIC_STRATEGY_API_URL || "http://localhost:4000";

// Friendly display names for strategy script names — edit these as needed
const STRATEGY_DISPLAY_NAMES: Record<string, string> = {
  evaluateEMACross: "EMA Crossover",
  surStrategy: "Suresh Strategy",
  chatGptStrategy: "ChatGPT Strategy",
  claudSurStrategy: "Claude Sur Strategy",
  utGptStrategy: "UT GPT",
  utGptStrategy1: "UT GPT v1",
  utGptStrategy2: "UT GPT v2",
  utGptStrategy3: "UT GPT v3",
  superDoubleUT: "Super Double UT",
  superUTBotStrategy: "Super UT Bot",
  VWAPUTBotStrategy: "VWAP Double UT Bot",
  sumeshStrategy: "Sumesh Strategy",
  sureshStrategy: "Suresh Strategy",
  utGptStrategy4: "UT GPT v4",
  utGptStrategy4X: "UT GPT v4X",
};

function getDisplayName(key: string) {
  return STRATEGY_DISPLAY_NAMES[key] || key;
}

type Props = {
  open: boolean;
  onClose: () => void;
};

export default function SettingsPopup({ open, onClose }: Props) {
  const [activeStrategy, setActiveStrategy] = useState<string>("");
  const [availableStrategies, setAvailableStrategies] = useState<string[]>([]);
  const [selectedStrategy, setSelectedStrategy] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: "success" | "error" } | null>(null);
  const [volume, setVolumeState] = useState(0.5);
  const { theme, setTheme } = useTheme();
  const { forceBuyEnabled, setForceBuyEnabled, desktopViewEnabled, setDesktopViewEnabled } = useTradeStore();

  // Auto Cutoff settings
  const [autoCutoffEnabled, setAutoCutoffEnabled] = useState(false);
  const [autoCutoffHours, setAutoCutoffHours] = useState("03");
  const [autoCutoffMinutes, setAutoCutoffMinutes] = useState("05");
  const [autoCutoffAmpm, setAutoCutoffAmpm] = useState("pm");
  const autoCutoffLoadedRef = useRef(false);
  const autoCutoffDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Watchdog settings
  const { settings: watchdogSettings, updateSettings: updateWatchdogSettings } = useSharedWatchdogSettings();
  const watchdogEnabled = watchdogSettings.watchdogEnabled;
  const watchdogCheckpoints = watchdogSettings.watchdogCheckpoints;
  const watchdogSlEnabled = watchdogSettings.watchdogSlEnabled;
  const watchdogSlPoints = watchdogSettings.watchdogSlPoints;
  const watchdogAiSlEnabled = watchdogSettings.watchdogAiSlEnabled;
  const watchdogAiSlPoints = watchdogSettings.watchdogAiSlPoints;
  const scalpingEnabled = watchdogSettings.scalpingEnabled;
  const scalpingMinHealthyBody = watchdogSettings.scalpingMinHealthyBody;
  const scalpingTargetPoints = watchdogSettings.scalpingTargetPoints;
  const scalpingTargetBuffer = watchdogSettings.scalpingTargetBuffer;
  const scalpingSymbols = watchdogSettings.scalpingSymbols;
  const liveReversalEnabled = watchdogSettings.liveReversalEnabled;
  const trendScalpEnabled = watchdogSettings.trendScalpEnabled;
  const scalpingPremiumConfirmPct = watchdogSettings.scalpingPremiumConfirmPct;
  const scalpingMinTargetHoldSec = watchdogSettings.scalpingMinTargetHoldSec;
  const trendScalpHoldSec = watchdogSettings.trendScalpHoldSec;
  const liveReversalMinHealthyBody = watchdogSettings.liveReversalMinHealthyBody;
  const liveReversalSlPoints = watchdogSettings.liveReversalSlPoints;
  const liveReversalSlHoldSec = watchdogSettings.liveReversalSlHoldSec;
  const liveReversalRoomMin = watchdogSettings.liveReversalRoomMin;
  const liveReversalRoomPts = watchdogSettings.liveReversalRoomPts;
  const pivotZoneWidthAtr = watchdogSettings.pivotZoneWidthAtr;
  const pivotZoneRoomAtr = watchdogSettings.pivotZoneRoomAtr;
  const scalpMacdFilter = watchdogSettings.scalpMacdFilter;
  const trendScalpMinHealthyBody = watchdogSettings.trendScalpMinHealthyBody;
  const trendScalpSlPoints = watchdogSettings.trendScalpSlPoints;
  const trendScalpSlHoldSec = watchdogSettings.trendScalpSlHoldSec;
  const trendJumpEnabled = watchdogSettings.trendJumpEnabled;
  const trendJumpMinHealthyBody = watchdogSettings.trendJumpMinHealthyBody;
  const trendJumpSlPoints = watchdogSettings.trendJumpSlPoints;
  const trendJumpSlHoldSec = watchdogSettings.trendJumpSlHoldSec;
  const trendJumpLiqEnabled = watchdogSettings.trendJumpLiqEnabled;
  const trendJumpLiqBufUp = watchdogSettings.trendJumpLiqBufUp;
  const trendJumpLiqBufDown = watchdogSettings.trendJumpLiqBufDown;
  const trendJumpLiqRejExit = watchdogSettings.trendJumpLiqRejExit;
  const sumeshEnabled = watchdogSettings.sumeshEnabled;
  const sumeshMinBody = watchdogSettings.sumeshMinBody;
  const sumeshMinBody2 = watchdogSettings.sumeshMinBody2;
  const sumeshTriggerPts = watchdogSettings.sumeshTriggerPts;
  const sumeshSlPoints = watchdogSettings.sumeshSlPoints;
  const sumeshSlHoldSec = watchdogSettings.sumeshSlHoldSec;
  const sumeshLiqEnabled = watchdogSettings.sumeshLiqEnabled;
  const sumeshLiqBufUp = watchdogSettings.sumeshLiqBufUp;
  const sumeshLiqBufDown = watchdogSettings.sumeshLiqBufDown;
  const sumeshLiqRejExit = watchdogSettings.sumeshLiqRejExit;
  const sureshEnabled = watchdogSettings.sureshEnabled;
  const sureshMinBody = watchdogSettings.sureshMinBody;
  const sureshTriggerPts = watchdogSettings.sureshTriggerPts;
  const sureshHoldSec = watchdogSettings.sureshHoldSec;
  const sureshMaxSec = watchdogSettings.sureshMaxSec;
  const sureshSlPoints = watchdogSettings.sureshSlPoints;
  const sureshSlHoldSec = watchdogSettings.sureshSlHoldSec;
  const labheshEnabled = watchdogSettings.labheshEnabled;
  const labheshLookback = watchdogSettings.labheshLookback;
  const labheshBreakPts = watchdogSettings.labheshBreakPts;
  const labheshSustainSec = watchdogSettings.labheshSustainSec;
  const labheshSlPoints = watchdogSettings.labheshSlPoints;
  const labheshSlHoldSec = watchdogSettings.labheshSlHoldSec;
  const labheshLiqEnabled = watchdogSettings.labheshLiqEnabled;
  const labheshLiqBufUp = watchdogSettings.labheshLiqBufUp;
  const labheshLiqBufDown = watchdogSettings.labheshLiqBufDown;
  const labheshLiqRejExit = watchdogSettings.labheshLiqRejExit;
  const burstEnabled = watchdogSettings.burstEnabled;
  const burstMinBody = watchdogSettings.burstMinBody;
  const burstRatePts = watchdogSettings.burstRatePts;
  const burstRateSec = watchdogSettings.burstRateSec;
  const burstNextPts = watchdogSettings.burstNextPts;
  const burstSlPoints = watchdogSettings.burstSlPoints;
  const burstSlHoldSec = watchdogSettings.burstSlHoldSec;

  const [watchdogTab, setWatchdogTab] = useState<"profit" | "negative">("profit");
  const watchdogLoadedRef = useRef(false);
  const watchdogDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Use shared AI settings across all components
  const { settings: aiSettings, updateSettings: updateAiSettings } = useSharedAiSettings();
  
  // Convenience getters
  const aiGuardEnabled = aiSettings.enabled;
  const aiEntryGuardEnabled = aiSettings.entryGuardEnabled;
  const aiReEntryGuardEnabled = aiSettings.reEntryGuardEnabled;
  const aiAutoExitEnabled = aiSettings.autoExitEnabled;
  const aiCandlesCount = aiSettings.candlesCount;
  const aiRecentCandlesCount = aiSettings.recentCandlesCount;
  const aiEntryBufferMaxCandles = aiSettings.entryBufferMaxCandles;
  const aiExitBufferCandles = aiSettings.exitBufferCandles;
  const aiConsiderVolume = aiSettings.considerVolume;
  const aiUseHeikinAshi = aiSettings.useHeikinAshi;
  const aiProvider = aiSettings.provider;
  const aiModel = aiSettings.model;
  const aiApiKey = aiSettings.apiKey;
  const isLocalEngine = aiProvider === "local" || aiProvider === "local_v2" || aiProvider === "local_v3" || aiProvider === "local_v4";

  // AI Guard info tooltips
  const [isEntryGuardInfoOpen, setIsEntryGuardInfoOpen] = useState(false);
  const [isAutoExitInfoOpen, setIsAutoExitInfoOpen] = useState(false);
  const [isCandlesInfoOpen, setIsCandlesInfoOpen] = useState(false);
  const [isProviderInfoOpen, setIsProviderInfoOpen] = useState(false);
  const [isApiKeyInfoOpen, setIsApiKeyInfoOpen] = useState(false);

  // Close tooltips when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest('button[aria-label*="info"]') || target.closest('[data-tooltip]')) return;
      setIsEntryGuardInfoOpen(false);
      setIsAutoExitInfoOpen(false);
      setIsCandlesInfoOpen(false);
      setIsProviderInfoOpen(false);
      setIsApiKeyInfoOpen(false);
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, []);

  // AI Guard test connection
  const [aiTestStatus, setAiTestStatus] = useState<"idle" | "testing" | "connected" | "failed">("idle");
  const [aiTestError, setAiTestError] = useState("");
  const aiDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const aiPrevKeyRef = useRef<string>("");
  const aiPrevProviderRef = useRef<string>("local");
  const aiPrevModelRef = useRef<string>("openai/gpt-oss-120b");

  // TEMP AI Testing
  const [tempCandleText, setTempCandleText] = useState("");
  const [tempStatus, setTempStatus] = useState<"idle" | "testing" | "done" | "error">("idle");
  const [tempTestingEnabled, setTempTestingEnabled] = useState(false);
  const [tempResult, setTempResult] = useState<null | { parsed: { marketRegime?: string; blockEntry?: boolean; suggestExit?: boolean; confidence?: number; reason?: string; rangeHigh?: number; rangeLow?: number } | null; rawResponse: string; candleCount: number; usedCount: number; model?: string; promptSent?: string; error?: string; ruleBreakdown?: { name: string; value: string; triggered: boolean }[] }>(null);

  // Load AI Guard settings from server on mount (cross-device), fall back to localStorage
  const aiSettingsLoadedRef = useRef(false);
  useEffect(() => {
    const stored = localStorage.getItem("soundVolume");
    if (stored) setVolumeState(parseFloat(stored));

    // Fetch Auto Cutoff settings from server
    fetch("/next-api/settings/auto-cutoff")
      .then((r) => r.json())
      .then((data) => {
        if (data && typeof data === "object") {
          setAutoCutoffEnabled(Boolean(data.autoCutoffEnabled));
          if (typeof data.autoCutoffHours === "string") setAutoCutoffHours(data.autoCutoffHours);
          if (typeof data.autoCutoffMinutes === "string") setAutoCutoffMinutes(data.autoCutoffMinutes);
          if (typeof data.autoCutoffAmpm === "string") setAutoCutoffAmpm(data.autoCutoffAmpm);
          autoCutoffLoadedRef.current = true;
        }
      })
      .catch(() => {
        autoCutoffLoadedRef.current = true;
      });

    // Fetch Watchdog settings from server
    fetch("/next-api/settings/watchdog")
      .then((r) => r.json())
      .then((data) => {
        if (data && typeof data === "object") {
          updateWatchdogSettings({
            watchdogEnabled: Boolean(data.watchdogEnabled),
            watchdogCheckpoints: Array.isArray(data.watchdogCheckpoints) ? data.watchdogCheckpoints : watchdogSettings.watchdogCheckpoints,
            watchdogSlEnabled: Boolean(data.watchdogSlEnabled),
            watchdogSlPoints: typeof data.watchdogSlPoints === "number" ? data.watchdogSlPoints : 15,
            watchdogAiSlEnabled: Boolean(data.watchdogAiSlEnabled),
            watchdogAiSlPoints: typeof data.watchdogAiSlPoints === "number" ? data.watchdogAiSlPoints : 10,
            scalpingEnabled: Boolean(data.scalpingEnabled),
            scalpingMinHealthyBody: typeof data.scalpingMinHealthyBody === "number" ? data.scalpingMinHealthyBody : 10,
            scalpingTargetPoints: typeof data.scalpingTargetPoints === "number" ? data.scalpingTargetPoints : 6,
            scalpingTargetBuffer: typeof data.scalpingTargetBuffer === "number" ? data.scalpingTargetBuffer : 3,
            scalpingSymbols: data.scalpingSymbols && typeof data.scalpingSymbols === "object" ? data.scalpingSymbols : {},
            liveReversalEnabled: typeof data.liveReversalEnabled === "boolean" ? data.liveReversalEnabled : true,
            trendScalpEnabled: Boolean(data.trendScalpEnabled),
            scalpingPremiumConfirmPct: typeof data.scalpingPremiumConfirmPct === "number" ? data.scalpingPremiumConfirmPct : 5,
            scalpingMinTargetHoldSec: typeof data.scalpingMinTargetHoldSec === "number" ? data.scalpingMinTargetHoldSec : 10,
            trendScalpHoldSec: typeof data.trendScalpHoldSec === "number" ? data.trendScalpHoldSec : 10,
            liveReversalMinHealthyBody: typeof data.liveReversalMinHealthyBody === "number" ? data.liveReversalMinHealthyBody : 10,
            liveReversalSlPoints: typeof data.liveReversalSlPoints === "number" ? data.liveReversalSlPoints : 8,
            liveReversalSlHoldSec: typeof data.liveReversalSlHoldSec === "number" ? data.liveReversalSlHoldSec : 80,
            liveReversalRoomMin: typeof data.liveReversalRoomMin === "number" ? data.liveReversalRoomMin : 30,
            liveReversalRoomPts: typeof data.liveReversalRoomPts === "number" ? data.liveReversalRoomPts : 40,
            pivotZoneWidthAtr: typeof data.pivotZoneWidthAtr === "number" ? data.pivotZoneWidthAtr : 0.3,
            pivotZoneRoomAtr: typeof data.pivotZoneRoomAtr === "number" ? data.pivotZoneRoomAtr : 0.4,
            scalpMacdFilter: typeof data.scalpMacdFilter === "boolean" ? data.scalpMacdFilter : true,
            trendScalpMinHealthyBody: typeof data.trendScalpMinHealthyBody === "number" ? data.trendScalpMinHealthyBody : 10,
            trendScalpSlPoints: typeof data.trendScalpSlPoints === "number" ? data.trendScalpSlPoints : 8,
            trendScalpSlHoldSec: typeof data.trendScalpSlHoldSec === "number" ? data.trendScalpSlHoldSec : 80,
            trendJumpEnabled: Boolean(data.trendJumpEnabled),
            trendJumpMinHealthyBody: typeof data.trendJumpMinHealthyBody === "number" ? data.trendJumpMinHealthyBody : 10,
            trendJumpSlPoints: typeof data.trendJumpSlPoints === "number" ? data.trendJumpSlPoints : 8,
            trendJumpSlHoldSec: typeof data.trendJumpSlHoldSec === "number" ? data.trendJumpSlHoldSec : 80,
            trendJumpLiqEnabled: Boolean(data.trendJumpLiqEnabled),
            trendJumpLiqBufUp: typeof data.trendJumpLiqBufUp === "number" ? data.trendJumpLiqBufUp : 15,
            trendJumpLiqBufDown: typeof data.trendJumpLiqBufDown === "number" ? data.trendJumpLiqBufDown : 15,
            trendJumpLiqRejExit: typeof data.trendJumpLiqRejExit === "number" ? data.trendJumpLiqRejExit : 5,
            sumeshEnabled: Boolean(data.sumeshEnabled),
            sumeshMinBody: typeof data.sumeshMinBody === "number" ? data.sumeshMinBody : 20,
            sumeshMinBody2: typeof data.sumeshMinBody2 === "number" ? data.sumeshMinBody2 : 20,
            sumeshTriggerPts: typeof data.sumeshTriggerPts === "number" ? data.sumeshTriggerPts : 5,
            sumeshSlPoints: typeof data.sumeshSlPoints === "number" ? data.sumeshSlPoints : 8,
            sumeshSlHoldSec: typeof data.sumeshSlHoldSec === "number" ? data.sumeshSlHoldSec : 80,
            sumeshLiqEnabled: Boolean(data.sumeshLiqEnabled),
            sumeshLiqBufUp: typeof data.sumeshLiqBufUp === "number" ? data.sumeshLiqBufUp : 15,
            sumeshLiqBufDown: typeof data.sumeshLiqBufDown === "number" ? data.sumeshLiqBufDown : 15,
            sumeshLiqRejExit: typeof data.sumeshLiqRejExit === "number" ? data.sumeshLiqRejExit : 5,
            sureshEnabled: Boolean(data.sureshEnabled),
            sureshMinBody: typeof data.sureshMinBody === "number" ? data.sureshMinBody : 20,
            sureshTriggerPts: typeof data.sureshTriggerPts === "number" ? data.sureshTriggerPts : 5,
            sureshHoldSec: typeof data.sureshHoldSec === "number" ? data.sureshHoldSec : 5,
            sureshMaxSec: typeof data.sureshMaxSec === "number" ? data.sureshMaxSec : 30,
            sureshSlPoints: typeof data.sureshSlPoints === "number" ? data.sureshSlPoints : 8,
            sureshSlHoldSec: typeof data.sureshSlHoldSec === "number" ? data.sureshSlHoldSec : 80,
            labheshEnabled: Boolean(data.labheshEnabled),
            labheshLookback: typeof data.labheshLookback === "number" ? data.labheshLookback : 10,
            labheshBreakPts: typeof data.labheshBreakPts === "number" ? data.labheshBreakPts : 5,
            labheshSustainSec: typeof data.labheshSustainSec === "number" ? data.labheshSustainSec : 30,
            labheshSlPoints: typeof data.labheshSlPoints === "number" ? data.labheshSlPoints : 8,
            labheshSlHoldSec: typeof data.labheshSlHoldSec === "number" ? data.labheshSlHoldSec : 80,
            labheshLiqEnabled: Boolean(data.labheshLiqEnabled),
            labheshLiqBufUp: typeof data.labheshLiqBufUp === "number" ? data.labheshLiqBufUp : 15,
            labheshLiqBufDown: typeof data.labheshLiqBufDown === "number" ? data.labheshLiqBufDown : 15,
            labheshLiqRejExit: typeof data.labheshLiqRejExit === "number" ? data.labheshLiqRejExit : 5,
            burstEnabled: Boolean(data.burstEnabled),
            burstMinBody: typeof data.burstMinBody === "number" ? data.burstMinBody : 10,
            burstRatePts: typeof data.burstRatePts === "number" ? data.burstRatePts : 1.5,
            burstRateSec: typeof data.burstRateSec === "number" ? data.burstRateSec : 1,
            burstNextPts: typeof data.burstNextPts === "number" ? data.burstNextPts : 5,
            burstSlPoints: typeof data.burstSlPoints === "number" ? data.burstSlPoints : 8,
            burstSlHoldSec: typeof data.burstSlHoldSec === "number" ? data.burstSlHoldSec : 80,
          });
          watchdogLoadedRef.current = true;
        }
      })
      .catch(() => {
        watchdogLoadedRef.current = true;
      });

    // Fetch AI Guard settings from server first (source of truth for cross-device)
    fetch("/next-api/ai/settings")
      .then((r) => r.json())
      .then((data) => {
        if (data && typeof data === "object") {
          updateAiSettings({
            enabled: Boolean(data.enabled),
            entryGuardEnabled: Boolean(data.entryGuardEnabled),
            reEntryGuardEnabled: Boolean(data.reEntryGuardEnabled),
            autoExitEnabled: Boolean(data.autoExitEnabled),
            candlesCount: typeof data.candlesCount === "number" ? data.candlesCount : 120,
            recentCandlesCount: typeof data.recentCandlesCount === "number" ? data.recentCandlesCount : 30,
            entryBufferMaxCandles: typeof data.entryBufferMaxCandles === "number" ? data.entryBufferMaxCandles : 1,
            exitBufferCandles: typeof data.exitBufferCandles === "number" ? data.exitBufferCandles : 3,
            considerVolume: typeof data.considerVolume === "boolean" ? data.considerVolume : false,
            useHeikinAshi: typeof data.useHeikinAshi === "boolean" ? data.useHeikinAshi : true,
            provider: typeof data.provider === "string" ? data.provider : "local",
            model: typeof data.model === "string" ? data.model : "openai/gpt-oss-120b",
            thinkingLevel: data.thinkingLevel === "low" ? "low" : "off",
            apiKey: Array.isArray(data.apiKeys) ? data.apiKeys.join("\n") : (typeof data.apiKey === "string" ? data.apiKey : ""),
          });
          // Sync to localStorage as cache
          localStorage.setItem("aiGuardEnabled", String(data.enabled));
          localStorage.setItem("aiEntryGuardEnabled", String(data.entryGuardEnabled));
          localStorage.setItem("aiReEntryGuardEnabled", String(data.reEntryGuardEnabled));
          localStorage.setItem("aiAutoExitEnabled", String(data.autoExitEnabled));
          localStorage.setItem("aiCandlesCount", String(data.candlesCount));
          localStorage.setItem("aiRecentCandlesCount", String(data.recentCandlesCount));
          localStorage.setItem("aiEntryBufferMaxCandles", String(data.entryBufferMaxCandles || 1));
          localStorage.setItem("aiExitBufferCandles", String(data.exitBufferCandles || 3));
          localStorage.setItem("aiConsiderVolume", String(data.considerVolume || false));
          localStorage.setItem("aiUseHeikinAshi", String(data.useHeikinAshi !== false));
          localStorage.setItem("aiProvider", data.provider);
          localStorage.setItem("aiModel", data.model || "openai/gpt-oss-120b");
          localStorage.setItem("aiApiKey", Array.isArray(data.apiKeys) ? data.apiKeys.join("\n") : (data.apiKey || ""));
        }
      })
      .catch(() => {
        // Server unreachable — fall back to localStorage
        const updates: any = {};
        const aiGuard = localStorage.getItem("aiGuardEnabled");
        if (aiGuard) updates.enabled = aiGuard === "true";
        const aiEntry = localStorage.getItem("aiEntryGuardEnabled");
        if (aiEntry) updates.entryGuardEnabled = aiEntry === "true";
        const aiReEntry = localStorage.getItem("aiReEntryGuardEnabled");
        if (aiReEntry) updates.reEntryGuardEnabled = aiReEntry === "true";
        const aiAutoExit = localStorage.getItem("aiAutoExitEnabled");
        if (aiAutoExit) updates.autoExitEnabled = aiAutoExit === "true";
        const aiCandles = localStorage.getItem("aiCandlesCount");
        if (aiCandles) updates.candlesCount = parseInt(aiCandles, 10);
        const aiRecentCandles = localStorage.getItem("aiRecentCandlesCount");
        if (aiRecentCandles) updates.recentCandlesCount = parseInt(aiRecentCandles, 10);
        const aiEntryBuffer = localStorage.getItem("aiEntryBufferMaxCandles");
        if (aiEntryBuffer) updates.entryBufferMaxCandles = parseInt(aiEntryBuffer, 10);
        const aiExitBuffer = localStorage.getItem("aiExitBufferCandles");
        if (aiExitBuffer) updates.exitBufferCandles = parseInt(aiExitBuffer, 10);
        const aiVol = localStorage.getItem("aiConsiderVolume");
        if (aiVol) updates.considerVolume = aiVol === "true";
        const aiHA = localStorage.getItem("aiUseHeikinAshi");
        if (aiHA) updates.useHeikinAshi = aiHA === "true";
        const aiProv = localStorage.getItem("aiProvider");
        if (aiProv) updates.provider = aiProv;
        const aiMdl = localStorage.getItem("aiModel");
        if (aiMdl) updates.model = aiMdl;
        const aiKey = localStorage.getItem("aiApiKey");
        if (aiKey) updates.apiKey = aiKey;
        if (Object.keys(updates).length > 0) updateAiSettings(updates);
      })
      .finally(() => {
        aiSettingsLoadedRef.current = true;
      });
  }, []);

  // Persist AI Guard settings to localStorage when they change
  useEffect(() => {
    localStorage.setItem("aiGuardEnabled", String(aiGuardEnabled));
    localStorage.setItem("aiEntryGuardEnabled", String(aiEntryGuardEnabled));
    localStorage.setItem("aiReEntryGuardEnabled", String(aiReEntryGuardEnabled));
    localStorage.setItem("aiAutoExitEnabled", String(aiAutoExitEnabled));
    localStorage.setItem("aiCandlesCount", String(aiCandlesCount));
    localStorage.setItem("aiRecentCandlesCount", String(aiRecentCandlesCount));
    localStorage.setItem("aiEntryBufferMaxCandles", String(aiEntryBufferMaxCandles));
    localStorage.setItem("aiExitBufferCandles", String(aiExitBufferCandles));
    localStorage.setItem("aiConsiderVolume", String(aiConsiderVolume));
    localStorage.setItem("aiUseHeikinAshi", String(aiUseHeikinAshi));
    localStorage.setItem("aiProvider", aiProvider);
    localStorage.setItem("aiModel", aiModel);
    localStorage.setItem("aiApiKey", aiApiKey);
  }, [aiGuardEnabled, aiEntryGuardEnabled, aiReEntryGuardEnabled, aiAutoExitEnabled, aiCandlesCount, aiRecentCandlesCount, aiEntryBufferMaxCandles, aiExitBufferCandles, aiConsiderVolume, aiUseHeikinAshi, aiProvider, aiModel, aiApiKey]);

  // POST AI Guard settings to backend (debounced, only after initial server load)
  const postAiSettings = useCallback(() => {
    if (!aiSettingsLoadedRef.current) return;
    if (aiDebounceRef.current) clearTimeout(aiDebounceRef.current);
    aiDebounceRef.current = setTimeout(() => {
      fetch("/next-api/ai/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: aiGuardEnabled,
          entryGuardEnabled: aiEntryGuardEnabled,
          reEntryGuardEnabled: aiReEntryGuardEnabled,
          autoExitEnabled: aiAutoExitEnabled,
          candlesCount: aiCandlesCount,
          recentCandlesCount: aiRecentCandlesCount,
          entryBufferMaxCandles: aiEntryBufferMaxCandles,
          exitBufferCandles: aiExitBufferCandles,
          considerVolume: aiConsiderVolume,
          useHeikinAshi: aiUseHeikinAshi,
          provider: aiProvider,
          model: aiModel,
          thinkingLevel: aiSettings.thinkingLevel,
          apiKeys: aiApiKey,
        }),
      }).catch(() => {});
    }, 500);
  }, [aiGuardEnabled, aiEntryGuardEnabled, aiReEntryGuardEnabled, aiAutoExitEnabled, aiCandlesCount, aiRecentCandlesCount, aiEntryBufferMaxCandles, aiExitBufferCandles, aiConsiderVolume, aiUseHeikinAshi, aiProvider, aiModel, aiSettings.thinkingLevel, aiApiKey]);

  useEffect(() => { postAiSettings(); }, [postAiSettings]);

  // Auto-save Auto Cutoff settings to server when changed
  useEffect(() => {
    if (!autoCutoffLoadedRef.current) return;
    if (autoCutoffDebounceRef.current) clearTimeout(autoCutoffDebounceRef.current);
    autoCutoffDebounceRef.current = setTimeout(() => {
      fetch("/next-api/settings/auto-cutoff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          autoCutoffEnabled,
          autoCutoffHours,
          autoCutoffMinutes,
          autoCutoffAmpm,
        }),
      }).catch((err) => console.error("Failed to save auto cutoff settings:", err));
    }, 300);
    return () => {
      if (autoCutoffDebounceRef.current) clearTimeout(autoCutoffDebounceRef.current);
    };
  }, [autoCutoffEnabled, autoCutoffHours, autoCutoffMinutes, autoCutoffAmpm]);

  // Auto-save Watchdog settings to server when changed
  useEffect(() => {
    if (!watchdogLoadedRef.current) return;
    if (watchdogDebounceRef.current) clearTimeout(watchdogDebounceRef.current);
    watchdogDebounceRef.current = setTimeout(() => {
      fetch("/next-api/settings/watchdog", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          watchdogEnabled,
          watchdogCheckpoints,
          watchdogSlEnabled,
          watchdogSlPoints,
          watchdogAiSlEnabled,
          watchdogAiSlPoints,
          scalpingEnabled,
          scalpingMinHealthyBody,
          scalpingTargetPoints,
          scalpingTargetBuffer,
          scalpingSymbols,
          liveReversalEnabled,
          trendScalpEnabled,
          scalpingPremiumConfirmPct,
          scalpingMinTargetHoldSec,
          trendScalpHoldSec,
          liveReversalMinHealthyBody,
          liveReversalSlPoints,
          liveReversalSlHoldSec,
          liveReversalRoomMin,
          liveReversalRoomPts,
          pivotZoneWidthAtr,
          pivotZoneRoomAtr,
          scalpMacdFilter,
          trendScalpMinHealthyBody,
          trendScalpSlPoints,
          trendScalpSlHoldSec,
          trendJumpEnabled,
          trendJumpMinHealthyBody,
          trendJumpSlPoints,
          trendJumpSlHoldSec,
          trendJumpLiqEnabled,
          trendJumpLiqBufUp,
          trendJumpLiqBufDown,
          trendJumpLiqRejExit,
          sumeshEnabled,
          sumeshMinBody,
          sumeshMinBody2,
          sumeshTriggerPts,
          sumeshSlPoints,
          sumeshSlHoldSec,
          sumeshLiqEnabled,
          sumeshLiqBufUp,
          sumeshLiqBufDown,
          sumeshLiqRejExit,
          sureshEnabled,
          sureshMinBody,
          sureshTriggerPts,
          sureshHoldSec,
          sureshMaxSec,
          sureshSlPoints,
          sureshSlHoldSec,
          labheshEnabled,
          labheshLookback,
          labheshBreakPts,
          labheshSustainSec,
          labheshSlPoints,
          labheshSlHoldSec,
          labheshLiqEnabled,
          labheshLiqBufUp,
          labheshLiqBufDown,
          labheshLiqRejExit,
          burstEnabled,
          burstMinBody,
          burstRatePts,
          burstRateSec,
          burstNextPts,
          burstSlPoints,
          burstSlHoldSec,
        }),
      }).catch((err) => console.error("Failed to save watchdog settings:", err));
    }, 300);
    return () => {
      if (watchdogDebounceRef.current) clearTimeout(watchdogDebounceRef.current);
    };
  }, [
    watchdogEnabled,
    watchdogCheckpoints,
    watchdogSlEnabled,
    watchdogSlPoints,
    watchdogAiSlEnabled,
    watchdogAiSlPoints,
    scalpingEnabled,
    scalpingMinHealthyBody,
    scalpingTargetPoints,
    scalpingTargetBuffer,
    scalpingSymbols,
    liveReversalEnabled,
    trendScalpEnabled,
    scalpingPremiumConfirmPct,
    scalpingMinTargetHoldSec,
    trendScalpHoldSec,
    liveReversalMinHealthyBody,
    liveReversalSlPoints,
    liveReversalSlHoldSec,
    liveReversalRoomMin,
    liveReversalRoomPts,
    pivotZoneWidthAtr,
    pivotZoneRoomAtr,
    scalpMacdFilter,
    trendScalpMinHealthyBody,
    trendScalpSlPoints,
    trendScalpSlHoldSec,
    trendJumpEnabled,
    trendJumpMinHealthyBody,
    trendJumpSlPoints,
    trendJumpSlHoldSec,
    trendJumpLiqEnabled,
    trendJumpLiqBufUp,
    trendJumpLiqBufDown,
    trendJumpLiqRejExit,
    sumeshEnabled,
    sumeshMinBody,
    sumeshMinBody2,
    sumeshTriggerPts,
    sumeshSlPoints,
    sumeshSlHoldSec,
    sumeshLiqEnabled,
    sumeshLiqBufUp,
    sumeshLiqBufDown,
    sumeshLiqRejExit,
    sureshEnabled,
    sureshMinBody,
    sureshTriggerPts,
    sureshHoldSec,
    sureshMaxSec,
    sureshSlPoints,
    sureshSlHoldSec,
    labheshEnabled,
    labheshLookback,
    labheshBreakPts,
    labheshSustainSec,
    labheshSlPoints,
    labheshSlHoldSec,
    labheshLiqEnabled,
    labheshLiqBufUp,
    labheshLiqBufDown,
    labheshLiqRejExit,
    burstEnabled,
    burstMinBody,
    burstRatePts,
    burstRateSec,
    burstNextPts,
    burstSlPoints,
    burstSlHoldSec,
  ]);

  // Test API key when it changes (or provider changes)
  const testAiConnection = useCallback(async () => {
    if (!aiApiKey) {
      setAiTestStatus("idle");
      return;
    }
    setAiTestStatus("testing");
    setAiTestError("");
    try {
      const res = await fetch("/next-api/ai/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: aiProvider, apiKeys: aiApiKey, model: aiModel }),
      });
      const data = await res.json();
      if (data.connected) {
        setAiTestStatus("connected");
      } else {
        setAiTestStatus("failed");
        setAiTestError(data.error || "Unknown error");
      }
    } catch {
      setAiTestStatus("failed");
      setAiTestError("Cannot reach server");
    }
  }, [aiApiKey, aiProvider, aiModel]);

  useEffect(() => {
    if (aiProvider === "local" || aiProvider === "local_v2" || aiProvider === "local_v3" || aiProvider === "local_v4") {
      setAiTestStatus("idle");
      return;
    }
    if (aiApiKey && (aiApiKey !== aiPrevKeyRef.current || aiProvider !== aiPrevProviderRef.current || aiModel !== aiPrevModelRef.current)) {
      aiPrevKeyRef.current = aiApiKey;
      aiPrevProviderRef.current = aiProvider;
      aiPrevModelRef.current = aiModel;
      const timer = setTimeout(() => { testAiConnection(); }, 800);
      return () => clearTimeout(timer);
    }
  }, [aiApiKey, aiProvider, aiModel, testAiConnection]);

  // Fetch current strategy info when popup opens
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setMessage(null);
    fetch(`${STRATEGY_URL}/strategy`)
      .then((r) => r.json())
      .then((data) => {
        setActiveStrategy(data.activeStrategy || "");
        setSelectedStrategy(data.activeStrategy || "");
        setAvailableStrategies(data.availableStrategies || []);
      })
      .catch(() => {
        setMessage({ text: "Failed to fetch strategy info", type: "error" });
      })
      .finally(() => setLoading(false));

    const handleStrategyChanged = (e: Event) => {
      const s = (e as CustomEvent)?.detail?.activeStrategy;
      if (s) {
        setActiveStrategy(s);
        setSelectedStrategy(s);
      }
    };
    window.addEventListener("strategy-changed", handleStrategyChanged);

    const strategyPoll = setInterval(() => {
      fetch(`${STRATEGY_URL}/strategy`)
        .then((r) => r.json())
        .then((data) => {
          if (data?.activeStrategy) {
            setActiveStrategy((prev) => {
              if (prev !== data.activeStrategy) {
                setSelectedStrategy(data.activeStrategy);
                return data.activeStrategy;
              }
              return prev;
            });
            if (Array.isArray(data.availableStrategies) && data.availableStrategies.length > 0) {
              setAvailableStrategies(data.availableStrategies);
            }
          }
        })
        .catch(() => {});
    }, 2000);

    return () => {
      window.removeEventListener("strategy-changed", handleStrategyChanged);
      clearInterval(strategyPoll);
    };
  }, [open]);

  const handleSave = async () => {
    if (!selectedStrategy || selectedStrategy === activeStrategy) return;
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch(`${STRATEGY_URL}/strategy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ strategy: selectedStrategy }),
      });
      const data = await res.json();
      if (res.ok) {
        setActiveStrategy(data.activeStrategy);
        setSelectedStrategy(data.activeStrategy);
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("strategy-changed", { detail: { activeStrategy: data.activeStrategy } }));
        }
        setMessage({ text: `Switched to ${getDisplayName(data.activeStrategy)}`, type: "success" });
      } else {
        setMessage({ text: data.message || "Failed to switch", type: "error" });
      }
    } catch {
      setMessage({ text: "Failed to connect to strategy server", type: "error" });
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "var(--theme-popup-backdrop)" }}
      onClick={onClose}
    >
      <div
        className="relative w-[380px] rounded-2xl flex flex-col overflow-hidden"
        style={{
          maxHeight: "90vh",
          maxWidth: "90%",
          background: "var(--theme-popup-bg)",
          color: "var(--theme-popup-text)",
          border: "3px solid var(--theme-popup-border)",
          boxShadow: "0 8px 32px rgba(0,0,0,0.18)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header - fixed */}
        <div className="flex items-center justify-between p-6 pb-5">
          <div className="flex items-center gap-2">
            <Settings size={20} style={{ color: "var(--theme-popup-border)" }} />
            <h2 className="text-lg font-bold" style={{ color: "var(--theme-popup-text)" }}>Settings</h2>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-full transition"
            style={{ background: "var(--theme-popup-border)", color: "#fff" }}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {/* Scrollable content */}
        <div className="flex-1 overflow-y-auto px-6 pb-6" style={{ scrollbarWidth: "thin" }}>
          {loading ? (
          <div className="text-sm py-4 text-center" style={{ color: "var(--theme-popup-label)" }}>Loading...</div>
        ) : (
          <>
            {/* Current strategy */}
            <div className="mb-5">
              <div className="text-xs font-medium mb-1" style={{ color: "var(--theme-popup-label)" }}>Current Running Strategy</div>
              <span
                className="text-xs px-2 py-0.5 rounded font-bold inline-block"
                style={{
                  background: "var(--theme-active-badge-bg, var(--theme-bg))",
                  color: "var(--theme-active-badge-text, #fff)",
                  fontSize: "10px",
                  letterSpacing: "0.5px",
                }}
              >
                {getDisplayName(activeStrategy)}
              </span>
            </div>

            {/* Strategy selector */}
            <div className="mb-5">
              <div className="flex items-center gap-2 mb-2">
                <GitBranch size={18} style={{ color: "var(--theme-popup-border)" }} />
                <h3 className="text-sm font-bold" style={{ color: "var(--theme-popup-text)" }}>Switch Strategy</h3>
              </div>
              <select
                value={selectedStrategy}
                onChange={(e) => {
                  setSelectedStrategy(e.target.value);
                  setMessage(null);
                }}
                className="w-full h-10 px-4 rounded-lg text-sm"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  color: "var(--theme-popup-text)",
                  border: "1px solid var(--theme-popup-field-border)",
                  outline: "none",
                }}
              >
                {availableStrategies.map((s) => (
                  <option key={s} value={s} style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>
                    {getDisplayName(s)}
                  </option>
                ))}
              </select>
            </div>

            {/* Save button */}
            <button
              onClick={handleSave}
              disabled={saving || selectedStrategy === activeStrategy}
              className="w-full h-10 rounded-lg text-sm font-semibold transition"
              style={{
                background: selectedStrategy === activeStrategy
                  ? "var(--theme-popup-field-bg)"
                  : "var(--theme-popup-border)",
                color: selectedStrategy === activeStrategy
                  ? "var(--theme-popup-label)"
                  : "#fff",
                cursor: selectedStrategy === activeStrategy ? "not-allowed" : "pointer",
                border: selectedStrategy === activeStrategy
                  ? "1px solid var(--theme-popup-field-border)"
                  : "none",
              }}
            >
              {saving ? "Saving..." : selectedStrategy === activeStrategy ? "No Change" : "Save"}
            </button>

            {/* Status message */}
            {message && (
              <div
                className="mt-3 text-xs px-3 py-2 rounded-lg text-center font-medium"
                style={{
                  background: message.type === "success" ? "rgba(10,155,63,0.1)" : "rgba(209,43,43,0.1)",
                  color: message.type === "success" ? "var(--theme-status-success)" : "var(--theme-status-loss)",
                }}
              >
                {message.text}
              </div>
            )}

            {/* Separator */}
            <div className="my-6" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }}></div>

            {/* Theme selector */}
            <div className="mb-5">
              <div className="flex items-center gap-2 mb-2">
                <Palette size={18} style={{ color: "var(--theme-popup-border)" }} />
                <h3 className="text-sm font-bold" style={{ color: "var(--theme-popup-text)" }}>Color Theme</h3>
              </div>
              <div className="flex items-center gap-5" style={{ marginTop: 14 }}>
                {[
                  { value: "default" as const, label: "Default", color: "#323335" },
                  { value: "blue" as const, label: "Blue", color: "#164c8e" },
                  { value: "brown" as const, label: "Brown", color: "#570101" },
                  { value: "purple" as const, label: "Deep Purple", color: "#7c3aed" },
                ].map((t) => (
                  <button
                    key={t.value}
                    type="button"
                    onClick={() => setTheme(t.value)}
                    title={t.label}
                    aria-label={`Select ${t.label} theme`}
                    className="cursor-pointer transition-transform hover:scale-110 active:scale-95 flex items-center justify-center p-0.5 rounded-full"
                    style={{
                      border: theme === t.value ? "2.5px solid var(--theme-popup-border)" : "2.5px solid transparent",
                    }}
                  >
                    <span
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: "50%",
                        background: t.color,
                        border: "1.5px solid rgba(255, 255, 255, 0.25)",
                        boxShadow: theme === t.value ? "0 0 0 2px var(--theme-popup-bg), 0 0 8px rgba(0,0,0,0.3)" : "0 1px 3px rgba(0,0,0,0.2)",
                        display: "block",
                      }}
                    />
                  </button>
                ))}
              </div>
            </div>

            {/* Separator */}
            <div className="my-6" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }}></div>

            {/* Volume control */}
            <div className="mb-5">
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <Volume2 size={18} style={{ color: "var(--theme-popup-border)" }} />
                  <h3 className="text-sm font-bold" style={{ color: "var(--theme-popup-text)" }}>Sound Volume</h3>
                </div>
                <span className="text-xs font-bold" style={{ color: "var(--theme-accent-gold, var(--theme-popup-border))" }}>{Math.round(volume * 100)}%</span>
              </div>
              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={volume}
                  onChange={(e) => {
                    const newVolume = parseFloat(e.target.value);
                    setVolumeState(newVolume);
                    setVolume(newVolume);
                  }}
                  className="flex-1 h-2 rounded-lg cursor-pointer appearance-auto"
                  style={{
                    accentColor: "var(--theme-accent-gold, var(--theme-popup-border))",
                  }}
                />
                <button
                  onClick={() => playSound("enter")}
                  className="p-2 rounded-lg transition hover:scale-105"
                  style={{ background: "var(--theme-popup-field-bg)", color: "var(--theme-accent-gold, var(--theme-popup-border))", border: "1px solid var(--theme-popup-field-border)" }}
                  aria-label="Test sound"
                >
                  <Play size={16} />
                </button>
              </div>
            </div>

            {/* Separator */}
            <div className="my-6" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }}></div>

            {/* Auto Cutoff Time setting */}
            <div className="mb-5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Clock size={18} style={{ color: "var(--theme-popup-border)" }} />
                  <h3 className="text-sm font-bold" style={{ color: "var(--theme-popup-text)" }}>Auto Cutoff Time</h3>
                </div>
                <button
                  type="button"
                  onClick={() => setAutoCutoffEnabled(!autoCutoffEnabled)}
                  style={{
                    width: 44,
                    height: 24,
                    borderRadius: 12,
                    background: autoCutoffEnabled ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                    boxShadow: autoCutoffEnabled ? "0 0 10px rgba(251, 191, 36, 0.45)" : "none",
                    position: "relative",
                    transition: "background 0.2s, box-shadow 0.2s",
                    border: "none",
                    cursor: "pointer",
                  }}
                >
                  <span
                    style={{
                      position: "absolute",
                      top: 3,
                      left: autoCutoffEnabled ? 23 : 3,
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      background: "#fff",
                      transition: "left 0.2s",
                      boxShadow: "0 1px 3px rgba(0,0,0,0.25)",
                    }}
                  />
                </button>
              </div>
              <div className="text-xs mt-1 font-medium" style={{ color: autoCutoffEnabled ? "var(--theme-status-success)" : "var(--theme-status-loss)" }}>
                {autoCutoffEnabled ? `Auto-sell active positions at ${autoCutoffHours}:${autoCutoffMinutes} ${autoCutoffAmpm.toUpperCase()}` : "Disabled"}
              </div>

              {/* Time inputs */}
              <div
                className={`mt-3 flex items-center gap-2 transition-opacity duration-200 ${
                  autoCutoffEnabled ? "opacity-100" : "opacity-35 pointer-events-none"
                }`}
              >
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={2}
                    value={autoCutoffHours}
                    disabled={!autoCutoffEnabled}
                    onChange={(e) => {
                      const val = e.target.value.replace(/\D/g, "").slice(0, 2);
                      setAutoCutoffHours(val);
                    }}
                    onBlur={() => {
                      let h = parseInt(autoCutoffHours, 10);
                      if (isNaN(h) || h < 1) h = 3;
                      if (h > 12) h = 12;
                      setAutoCutoffHours(String(h).padStart(2, "0"));
                    }}
                    className="w-12 h-8 px-1 border rounded text-center text-sm font-semibold focus:outline-none"
                    style={{
                      background: "var(--theme-popup-field-bg)",
                      color: "var(--theme-popup-text)",
                      borderColor: "var(--theme-popup-field-border)",
                    }}
                    placeholder="03"
                  />
                  <span className="font-bold text-sm" style={{ color: "var(--theme-popup-text)" }}>:</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={2}
                    value={autoCutoffMinutes}
                    disabled={!autoCutoffEnabled}
                    onChange={(e) => {
                      const val = e.target.value.replace(/\D/g, "").slice(0, 2);
                      setAutoCutoffMinutes(val);
                    }}
                    onBlur={() => {
                      let m = parseInt(autoCutoffMinutes, 10);
                      if (isNaN(m) || m < 0) m = 5;
                      if (m > 59) m = 59;
                      setAutoCutoffMinutes(String(m).padStart(2, "0"));
                    }}
                    className="w-12 h-8 px-1 border rounded text-center text-sm font-semibold focus:outline-none"
                    style={{
                      background: "var(--theme-popup-field-bg)",
                      color: "var(--theme-popup-text)",
                      borderColor: "var(--theme-popup-field-border)",
                    }}
                    placeholder="05"
                  />
                </div>
                <select
                  value={autoCutoffAmpm}
                  disabled={!autoCutoffEnabled}
                  onChange={(e) => setAutoCutoffAmpm(e.target.value.toLowerCase())}
                  className="h-8 px-2 border rounded text-sm font-semibold focus:outline-none cursor-pointer"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    color: "var(--theme-popup-text)",
                    borderColor: "var(--theme-popup-field-border)",
                  }}
                >
                  <option value="pm">PM</option>
                  <option value="am">AM</option>
                </select>
              </div>
            </div>

            {/* Separator */}
            <div className="my-6" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }}></div>

            {/* Watchdog section */}
            <div className="mb-5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Dog size={18} style={{ color: "var(--theme-popup-border)" }} />
                  <h3 className="text-sm font-bold" style={{ color: "var(--theme-popup-text)" }}>Watchdog</h3>
                </div>
                <button
                  type="button"
                  onClick={() => updateWatchdogSettings({ watchdogEnabled: !watchdogEnabled })}
                  style={{
                    width: 44,
                    height: 24,
                    borderRadius: 12,
                    background: watchdogEnabled ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                    boxShadow: watchdogEnabled ? "0 0 10px rgba(251, 191, 36, 0.45)" : "none",
                    position: "relative",
                    transition: "background 0.2s, box-shadow 0.2s",
                    border: "none",
                    cursor: "pointer",
                  }}
                >
                  <span
                    style={{
                      position: "absolute",
                      top: 3,
                      left: watchdogEnabled ? 23 : 3,
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      background: "#fff",
                      transition: "left 0.2s",
                      boxShadow: "0 1px 3px rgba(0,0,0,0.25)",
                    }}
                  />
                </button>
              </div>

              {watchdogEnabled && (
              <>
              <div
                className="grid grid-cols-2 p-1 rounded-xl mt-3.5 mb-2"
                style={{
                  background: "var(--theme-popup-field-bg)",
                  border: "1px solid var(--theme-popup-field-border)",
                }}
              >
                <button
                  type="button"
                  onClick={() => setWatchdogTab("profit")}
                  className="py-1.5 rounded-lg text-xs font-bold text-center transition"
                  style={{
                    background: watchdogTab === "profit" ? "var(--theme-popup-border)" : "transparent",
                    color: watchdogTab === "profit" ? "#fff" : "var(--theme-popup-label)",
                    boxShadow: watchdogTab === "profit" ? "0 1px 3px rgba(0,0,0,0.18)" : "none",
                  }}
                >
                  Checkpoints
                </button>
                <button
                  type="button"
                  onClick={() => setWatchdogTab("negative")}
                  className="py-1.5 rounded-lg text-xs font-bold text-center transition"
                  style={{
                    background: watchdogTab === "negative" ? "var(--theme-popup-border)" : "transparent",
                    color: watchdogTab === "negative" ? "#fff" : "var(--theme-popup-label)",
                    boxShadow: watchdogTab === "negative" ? "0 1px 3px rgba(0,0,0,0.18)" : "none",
                  }}
                >
                  More
                </button>
              </div>

              {watchdogTab === "profit" && (
                <>
                  <div className="flex items-baseline gap-2 mt-1 mb-3">
                    <span className="text-xs font-bold uppercase tracking-wider" style={{ color: "var(--theme-popup-text)" }}>Checkpoints</span>
                    <span className="text-[11px]" style={{ color: "var(--theme-popup-label)" }}>Based on current trade points achieved</span>
                  </div>

                  <div className="space-y-2">
                    {watchdogCheckpoints.map((cp, idx) => (
                      <div
                        key={idx}
                        className="p-2.5 rounded-lg border flex flex-col gap-2"
                        style={{
                          background: "var(--theme-popup-field-bg)",
                          borderColor: "var(--theme-popup-field-border)",
                        }}
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold" style={{ color: "var(--theme-popup-text)" }}>
                            CP {idx + 1} Points
                          </span>
                          <div className="flex items-center gap-1">
                            <span className="text-xs font-bold text-emerald-400">+</span>
                            <input
                              type="number"
                              min={0}
                              max={999}
                              value={cp.points}
                              disabled={!watchdogEnabled}
                              onChange={(e) => {
                                const val = Number(e.target.value) || 0;
                                const updated = [...watchdogCheckpoints];
                                updated[idx] = { ...updated[idx], points: val };
                                updateWatchdogSettings({ watchdogCheckpoints: updated });
                              }}
                              className="w-16 h-7 px-1 border rounded text-center text-xs font-semibold focus:outline-none"
                              style={{
                                background: "var(--theme-popup-bg)",
                                color: "var(--theme-popup-text)",
                                borderColor: "var(--theme-popup-field-border)",
                              }}
                            />
                            <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>pts</span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between pt-1 border-t border-white/5">
                          <span className="text-[11px]" style={{ color: "var(--theme-popup-label)" }}>
                            Break when reach below
                          </span>
                          <div className="flex items-center gap-1">
                            <span className="text-xs font-bold text-amber-400">+</span>
                            <input
                              type="number"
                              min={0}
                              max={999}
                              value={cp.breakBelow}
                              disabled={!watchdogEnabled}
                              onChange={(e) => {
                                const val = Number(e.target.value) || 0;
                                const updated = [...watchdogCheckpoints];
                                updated[idx] = { ...updated[idx], breakBelow: val };
                                updateWatchdogSettings({ watchdogCheckpoints: updated });
                              }}
                              className="w-16 h-7 px-1 border rounded text-center text-xs font-semibold focus:outline-none"
                              style={{
                                background: "var(--theme-popup-bg)",
                                color: "var(--theme-popup-text)",
                                borderColor: "var(--theme-popup-field-border)",
                              }}
                            />
                            <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>pts</span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between pt-1 border-t border-white/5">
                          <span className="text-[11px]" style={{ color: "var(--theme-popup-label)" }}>
                            Trail peak to next CP
                          </span>
                          <button
                            type="button"
                            disabled={!watchdogEnabled}
                            onClick={() => {
                              const updated = [...watchdogCheckpoints];
                              updated[idx] = { ...updated[idx], trailing: !cp.trailing };
                              updateWatchdogSettings({ watchdogCheckpoints: updated });
                            }}
                            style={{
                              height: 24,
                              padding: "0 12px",
                              fontSize: 11,
                              fontWeight: 700,
                              borderRadius: 12,
                              border: "none",
                              cursor: watchdogEnabled ? "pointer" : "not-allowed",
                              background: cp.trailing ? "#6366f1" : "var(--theme-popup-bg)",
                              color: cp.trailing ? "#ffffff" : "var(--theme-popup-label)",
                              opacity: watchdogEnabled ? 1 : 0.45,
                              transition: "all 0.15s ease",
                            }}
                          >
                            Trail
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {watchdogTab === "negative" && (
                <>
                  <div className="flex items-baseline gap-2 mt-1 mb-3">
                    <span className="text-xs font-bold uppercase tracking-wider" style={{ color: "var(--theme-popup-text)" }}>SL Trigger Point</span>
                    <span className="text-[11px]" style={{ color: "var(--theme-popup-label)" }}>Exit trigger when position moves backwards</span>
                  </div>

                  <div
                    className="p-2.5 rounded-lg border flex flex-col gap-2.5"
                    style={{
                      background: "var(--theme-popup-field-bg)",
                      borderColor: "var(--theme-popup-field-border)",
                    }}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold" style={{ color: "var(--theme-popup-text)" }}>
                        SL Checkpoint
                      </span>
                      <div className="flex items-center gap-1">
                        <span className="text-xs font-bold text-rose-400">-</span>
                        <input
                          type="number"
                          min={0}
                          max={999}
                          value={watchdogSlPoints}
                          disabled={!watchdogEnabled}
                          onChange={(e) => updateWatchdogSettings({ watchdogSlPoints: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 h-7 px-1 border rounded text-center text-xs font-semibold focus:outline-none"
                          style={{
                            background: "var(--theme-popup-bg)",
                            color: "var(--theme-popup-text)",
                            borderColor: "var(--theme-popup-field-border)",
                          }}
                        />
                        <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>pts</span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-1 border-t border-white/5">
                      <span className="text-[11px]" style={{ color: "var(--theme-popup-label)" }}>
                        Enable SL Exit
                      </span>
                      <input
                        type="checkbox"
                        checked={watchdogSlEnabled}
                        disabled={!watchdogEnabled}
                        onChange={(e) => updateWatchdogSettings({ watchdogSlEnabled: e.target.checked })}
                        className="h-4 w-4 accent-rose-500 cursor-pointer rounded"
                      />
                    </div>

                    <div className="text-[10px] pt-1 border-t border-white/5" style={{ color: "var(--theme-popup-label)" }}>
                      When enabled, triggers exit if LTP drops backwards by {watchdogSlPoints} pts below entry.
                    </div>
                  </div>

                  <div className="mt-4 mb-3" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }} />

                  <div className="flex items-baseline gap-2 mb-3">
                    <span className="text-xs font-bold uppercase tracking-wider" style={{ color: "var(--theme-popup-text)" }}>SL Watch — AI Buffered Trigger</span>
                    <span className="text-[11px]" style={{ color: "var(--theme-popup-label)" }}>Drop guard for AI buffer BUYs</span>
                  </div>

                  <div
                    className="p-2.5 rounded-lg border flex flex-col gap-2.5"
                    style={{
                      background: "var(--theme-popup-field-bg)",
                      borderColor: "var(--theme-popup-field-border)",
                    }}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold" style={{ color: "var(--theme-popup-text)" }}>
                        Buffer Watch
                      </span>
                      <div className="flex items-center gap-1">
                        <span className="text-xs font-bold text-rose-400">-</span>
                        <input
                          type="number"
                          min={0}
                          max={999}
                          value={watchdogAiSlPoints}
                          disabled={!watchdogEnabled}
                          onChange={(e) => updateWatchdogSettings({ watchdogAiSlPoints: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 h-7 px-1 border rounded text-center text-xs font-semibold focus:outline-none"
                          style={{
                            background: "var(--theme-popup-bg)",
                            color: "var(--theme-popup-text)",
                            borderColor: "var(--theme-popup-field-border)",
                          }}
                        />
                        <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>pts</span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-1 border-t border-white/5">
                      <span className="text-[11px]" style={{ color: "var(--theme-popup-label)" }}>
                        Enable Buffer Watch
                      </span>
                      <input
                        type="checkbox"
                        checked={watchdogAiSlEnabled}
                        disabled={!watchdogEnabled}
                        onChange={(e) => updateWatchdogSettings({ watchdogAiSlEnabled: e.target.checked })}
                        className="h-4 w-4 accent-rose-500 cursor-pointer rounded"
                      />
                    </div>

                    <div className="text-[10px] pt-1 border-t border-white/5" style={{ color: "var(--theme-popup-label)" }}>
                      Watches the entry candle + next candle: quiet first 20s of each, then exits if LTP drops {watchdogAiSlPoints} pts below the buy price. Watch ends after 2 candles.
                    </div>
                  </div>

                  <div className="mt-4 mb-0" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }} />

                  {/* Scalping Area (Mobile) */}
                  <ScalpingWatchdogSection disabled={!watchdogEnabled} isMobile={true} />
                </>
              )}
              </>
              )}
            </div>

            {/* Separator */}
            <div className="my-6" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }}></div>

            {/* Force Buy toggle */}
            <div className="mb-5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Zap size={18} style={{ color: "var(--theme-popup-border)" }} />
                  <h3 className="text-sm font-bold" style={{ color: "var(--theme-popup-text)" }}>Force Buy Button</h3>
                </div>
                <button
                  type="button"
                  onClick={() => setForceBuyEnabled(!forceBuyEnabled)}
                  style={{
                    width: 44,
                    height: 24,
                    borderRadius: 12,
                    background: forceBuyEnabled ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                    boxShadow: forceBuyEnabled ? "0 0 10px rgba(251, 191, 36, 0.45)" : "none",
                    position: "relative",
                    transition: "background 0.2s, box-shadow 0.2s",
                    border: "none",
                    cursor: "pointer",
                  }}
                >
                  <span
                    style={{
                      position: "absolute",
                      top: 3,
                      left: forceBuyEnabled ? 23 : 3,
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      background: "#fff",
                      transition: "left 0.2s",
                      boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                    }}
                  />
                </button>
              </div>
              <div className="text-xs mt-1 font-medium" style={{ color: forceBuyEnabled ? "var(--theme-status-success)" : "var(--theme-status-loss)" }}>
                {forceBuyEnabled ? "Enabled" : "Disabled (self-control mode)"}
              </div>
            </div>

            {/* Separator */}
            <div className="my-6" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }}></div>

            {/* Desktop View toggle */}
            <div className="mb-5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Monitor size={18} style={{ color: "var(--theme-popup-border)" }} />
                  <h3 className="text-sm font-bold" style={{ color: "var(--theme-popup-text)" }}>Switch to Desktop View</h3>
                </div>
                <button
                  type="button"
                  onClick={() => setDesktopViewEnabled(!desktopViewEnabled)}
                  style={{
                    width: 44,
                    height: 24,
                    borderRadius: 12,
                    background: desktopViewEnabled ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                    boxShadow: desktopViewEnabled ? "0 0 10px rgba(251, 191, 36, 0.45)" : "none",
                    position: "relative",
                    transition: "background 0.2s, box-shadow 0.2s",
                    border: "none",
                    cursor: "pointer",
                  }}
                >
                  <span
                    style={{
                      position: "absolute",
                      top: 3,
                      left: desktopViewEnabled ? 23 : 3,
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      background: "#fff",
                      transition: "left 0.2s",
                      boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                    }}
                  />
                </button>
              </div>
              <div className="text-xs mt-1 font-medium" style={{ color: desktopViewEnabled ? "var(--theme-status-success)" : "var(--theme-status-loss)" }}>
                {desktopViewEnabled ? "Enabled" : "Disabled"}
              </div>
            </div>

            {/* Separator */}
            <div className="my-6" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }}></div>

            {/* AI Guard section */}
            <div className="mb-5">
              {/* Section header with master toggle */}
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Shield size={18} style={{ color: "var(--theme-popup-border)" }} />
                  <h3 className="text-sm font-bold" style={{ color: "var(--theme-popup-text)" }}>AI Guard</h3>
                </div>
                <button
                  type="button"
                  onClick={() => updateAiSettings({ enabled: !aiGuardEnabled })}
                  style={{
                    width: 44,
                    height: 24,
                    borderRadius: 12,
                    background: aiGuardEnabled ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                    boxShadow: aiGuardEnabled ? "0 0 10px rgba(251, 191, 36, 0.45)" : "none",
                    position: "relative",
                    transition: "background 0.2s, box-shadow 0.2s",
                    border: "none",
                    cursor: "pointer",
                  }}
                >
                  <span
                    style={{
                      position: "absolute",
                      top: 3,
                      left: aiGuardEnabled ? 23 : 3,
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      background: "#fff",
                      transition: "left 0.2s",
                      boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                    }}
                  />
                </button>
              </div>

              <div className="text-xs mb-3 font-semibold" style={{ color: aiGuardEnabled ? "var(--theme-status-success)" : "var(--theme-popup-label)" }}>
                {aiGuardEnabled ? ((aiProvider === "local" || aiProvider === "local_v2" || aiProvider === "local_v3" || aiProvider === "local_v4") ? `Active — ${aiProvider === "local_v4" ? "Choppy Filter" : aiProvider === "local_v3" ? "Swift Trend Sniper" : aiProvider === "local_v2" ? "Choppy & Spike Guard" : "Rule Engine"}` : (aiApiKey ? (aiTestStatus === "connected" ? "Active" : aiTestStatus === "failed" ? "Enabled but API key invalid" : "Enabled — testing connection...") : "Enabled but no API keys — add keys to activate")) : "Disabled"}
              </div>

              {aiGuardEnabled && (
                <div style={{ padding: 16, borderRadius: 14, background: "var(--theme-popup-subcard-bg)", border: "1px solid var(--theme-popup-subcard-border)", boxShadow: "0 4px 16px rgba(0,0,0,0.25)" }}>
                  {/* Entry Guard toggle */}
                  <div className="mb-3">
                    <div className="flex items-center justify-between">
                      <div className="relative flex items-center gap-1.5">
                        <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Enable EntryGuard</label>
                        <button
                          type="button"
                          onClick={() => setIsEntryGuardInfoOpen((prev) => !prev)}
                          className="flex h-5 w-5 items-center justify-center rounded-full border text-gray-500 hover:text-gray-700"
                          style={{ borderColor: "var(--theme-popup-field-border)" }}
                          aria-label="EntryGuard info"
                        >
                          <HelpCircle className="h-3 w-3" />
                        </button>
                        {isEntryGuardInfoOpen && (
                          <div
                            data-tooltip
                            className="absolute left-0 top-7 w-60 rounded-md p-2 shadow-lg"
                            style={{ zIndex: 9, background: "rgba(0,0,0,0.8)", color: "#fff", fontSize: "11px", lineHeight: "18px" }}
                          >
                            Blocks UT bot BUY when market is sideways. Prevents bad entries before they happen.
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => updateAiSettings({ entryGuardEnabled: !aiEntryGuardEnabled })}
                        style={{
                          width: 36,
                          height: 20,
                          borderRadius: 10,
                          background: aiEntryGuardEnabled ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                          boxShadow: aiEntryGuardEnabled ? "0 0 8px rgba(251, 191, 36, 0.4)" : "none",
                          position: "relative",
                          transition: "background 0.2s, box-shadow 0.2s",
                          border: "none",
                          cursor: "pointer",
                        }}
                      >
                        <span
                          style={{
                            position: "absolute",
                            top: 2,
                            left: aiEntryGuardEnabled ? 19 : 2,
                            width: 16,
                            height: 16,
                            borderRadius: "50%",
                            background: "#fff",
                            transition: "left 0.2s",
                            boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                          }}
                        />
                      </button>
                    </div>
                  </div>

                  {/* Re-Entry Guard toggle */}
                  <div className="mb-3">
                    <div className="flex items-center justify-between">
                      <div className="relative flex items-center gap-1.5">
                        <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Enable Re-Entry Guard</label>
                      </div>
                      <button
                        type="button"
                        onClick={() => updateAiSettings({ reEntryGuardEnabled: !aiReEntryGuardEnabled })}
                        style={{
                          width: 36,
                          height: 20,
                          borderRadius: 10,
                          background: aiReEntryGuardEnabled ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                          boxShadow: aiReEntryGuardEnabled ? "0 0 8px rgba(251, 191, 36, 0.4)" : "none",
                          position: "relative",
                          transition: "background 0.2s, box-shadow 0.2s",
                          border: "none",
                          cursor: "pointer",
                        }}
                      >
                        <span
                          style={{
                            position: "absolute",
                            top: 2,
                            left: aiReEntryGuardEnabled ? 19 : 2,
                            width: 16,
                            height: 16,
                            borderRadius: "50%",
                            background: "#fff",
                            transition: "left 0.2s",
                            boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                          }}
                        />
                      </button>
                    </div>
                  </div>

                  {/* Auto-execute exits toggle */}
                  <div className="mb-3">
                    <div className="flex items-center justify-between">
                      <div className="relative flex items-center gap-1.5">
                        <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Auto-execute exits</label>
                        <button
                          type="button"
                          onClick={() => setIsAutoExitInfoOpen((prev) => !prev)}
                          className="flex h-5 w-5 items-center justify-center rounded-full border text-gray-500 hover:text-gray-700"
                          style={{ borderColor: "var(--theme-popup-field-border)" }}
                          aria-label="Auto-exit info"
                        >
                          <HelpCircle className="h-3 w-3" />
                        </button>
                        {isAutoExitInfoOpen && (
                          <div
                            data-tooltip
                            className="absolute left-0 top-7 w-60 rounded-md p-2 shadow-lg"
                            style={{ zIndex: 9, background: "rgba(0,0,0,0.8)", color: "#fff", fontSize: "11px", lineHeight: "18px" }}
                          >
                            When OFF, AI only shows exit suggestions. When ON, AI exits the trade automatically when it detects sideways or reversal conditions. For sideways, it waits 30s (retrying every 10s) before exit.
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => updateAiSettings({ autoExitEnabled: !aiAutoExitEnabled })}
                        style={{
                          width: 36,
                          height: 20,
                          borderRadius: 10,
                          background: aiAutoExitEnabled ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                          boxShadow: aiAutoExitEnabled ? "0 0 8px rgba(251, 191, 36, 0.4)" : "none",
                          position: "relative",
                          transition: "background 0.2s, box-shadow 0.2s",
                          border: "none",
                          cursor: "pointer",
                        }}
                      >
                        <span
                          style={{
                            position: "absolute",
                            top: 2,
                            left: aiAutoExitEnabled ? 19 : 2,
                            width: 16,
                            height: 16,
                            borderRadius: "50%",
                            background: "#fff",
                            transition: "left 0.2s",
                            boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                          }}
                        />
                      </button>
                    </div>
                  </div>

                  {/* Exit buffer (sideways confirmation candles) */}
                  {aiAutoExitEnabled && (
                    <div className="mb-3">
                      <div className="flex items-center justify-between mb-1">
                        <div className="relative flex items-center gap-1.5">
                          <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Exit buffer (sideways)</label>
                        </div>
                        <div className="flex items-center gap-2">
                          <ClampedNumericField
                            value={aiExitBufferCandles}
                            onChange={(val) => updateAiSettings({ exitBufferCandles: val })}
                            min={1}
                            max={30}
                            className="w-16 h-7 px-2 rounded-lg text-xs text-center"
                            style={{
                              background: "var(--theme-popup-field-bg)",
                              color: "var(--theme-accent-gold, var(--theme-popup-text))",
                              border: "1px solid var(--theme-popup-field-border)",
                              fontWeight: 700,
                            }}
                          />
                          <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>candles</span>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Candles count input */}
                  <div className="mb-3">
                    <div className="flex items-center justify-between mb-1">
                      <div className="relative flex items-center gap-1.5">
                        <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Candles for analysis</label>
                        <button
                          type="button"
                          onClick={() => setIsCandlesInfoOpen((prev) => !prev)}
                          className="flex h-5 w-5 items-center justify-center rounded-full border text-gray-500 hover:text-gray-700"
                          style={{ borderColor: "var(--theme-popup-field-border)" }}
                          aria-label="Candles count info"
                        >
                          <HelpCircle className="h-3 w-3" />
                        </button>
                        {isCandlesInfoOpen && (
                          <div
                            data-tooltip
                            className="absolute left-0 top-7 w-60 rounded-md p-2 shadow-lg"
                            style={{ zIndex: 9, background: "rgba(0,0,0,0.8)", color: "#fff", fontSize: "11px", lineHeight: "18px" }}
                          >
                            Number of 1-minute candles sent to AI for analysis. More candles = better context but slower response. 120 candles = 2 hours of price action.
                          </div>
                        )}
                      </div>
                      <ClampedNumericField
                        value={aiCandlesCount}
                        onChange={(val) => updateAiSettings({ candlesCount: val })}
                        min={60}
                        max={240}
                        className="w-16 h-7 px-2 rounded-lg text-xs text-center"
                        style={{
                          background: "var(--theme-popup-field-bg)",
                          color: "var(--theme-accent-gold, var(--theme-popup-text))",
                          border: "1px solid var(--theme-popup-field-border)",
                          fontWeight: 700,
                        }}
                      />
                    </div>
                  </div>

                  {/* Recent Candles Weight */}
                  <div className="mb-3">
                    <div className="flex items-center justify-between mb-1">
                      <div className="relative flex items-center gap-1.5">
                        <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Recent Candles Weight</label>
                      </div>
                      <ClampedNumericField
                        value={aiRecentCandlesCount}
                        onChange={(val) => updateAiSettings({ recentCandlesCount: val })}
                        min={10}
                        max={60}
                        className="w-16 h-7 px-2 rounded-lg text-xs text-center"
                        style={{
                          background: "var(--theme-popup-field-bg)",
                          color: "var(--theme-accent-gold, var(--theme-popup-text))",
                          border: "1px solid var(--theme-popup-field-border)",
                          fontWeight: 700,
                        }}
                      />
                    </div>
                  </div>

                  {/* Buffer Buy upto */}
                  <div className="mb-3">
                    <div className="flex items-center justify-between mb-1">
                      <div className="relative flex items-center gap-1.5">
                        <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Buffer Buy upto</label>
                      </div>
                      <div className="flex items-center gap-2">
                        <ClampedNumericField
                          value={aiEntryBufferMaxCandles}
                          onChange={(val) => updateAiSettings({ entryBufferMaxCandles: val })}
                          min={0}
                          max={100}
                          className="w-16 h-7 px-2 rounded-lg text-xs text-center"
                          style={{
                            background: "var(--theme-popup-field-bg)",
                            color: "var(--theme-accent-gold, var(--theme-popup-text))",
                            border: "1px solid var(--theme-popup-field-border)",
                            fontWeight: 700,
                          }}
                        />
                        <span className="text-[10px]" style={{ color: "var(--theme-popup-label)" }}>candles</span>
                      </div>
                    </div>
                  </div>

                  {/* Consider Volume toggle */}
                  <div className="mb-3">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Consider Volume</label>
                      <button
                        type="button"
                        onClick={() => updateAiSettings({ considerVolume: !aiConsiderVolume })}
                        style={{
                          width: 36,
                          height: 20,
                          borderRadius: 10,
                          background: aiConsiderVolume ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                          boxShadow: aiConsiderVolume ? "0 0 8px rgba(251, 191, 36, 0.4)" : "none",
                          position: "relative",
                          transition: "background 0.2s, box-shadow 0.2s",
                          border: "none",
                          cursor: "pointer",
                        }}
                      >
                        <span
                          style={{
                            position: "absolute",
                            top: 2,
                            left: aiConsiderVolume ? 19 : 2,
                            width: 16,
                            height: 16,
                            borderRadius: "50%",
                            background: "#fff",
                            transition: "left 0.2s",
                            boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                          }}
                        />
                      </button>
                    </div>
                    <div className="text-xs mt-0.5" style={{ color: "var(--theme-popup-label)" }}>
                      Include volume data in AI prompt for analysis
                    </div>
                  </div>

                  {/* Heikin-Ashi Smoothing toggle */}
                  <div className="mb-3">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Heikin-Ashi Smoothing</label>
                      <button
                        type="button"
                        onClick={() => updateAiSettings({ useHeikinAshi: !aiUseHeikinAshi })}
                        style={{
                          width: 36,
                          height: 20,
                          borderRadius: 10,
                          background: aiUseHeikinAshi ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                          boxShadow: aiUseHeikinAshi ? "0 0 8px rgba(251, 191, 36, 0.4)" : "none",
                          position: "relative",
                          transition: "background 0.2s, box-shadow 0.2s",
                          border: "none",
                          cursor: "pointer",
                        }}
                      >
                        <span
                          style={{
                            position: "absolute",
                            top: 2,
                            left: aiUseHeikinAshi ? 19 : 2,
                            width: 16,
                            height: 16,
                            borderRadius: "50%",
                            background: "#fff",
                            transition: "left 0.2s",
                            boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                          }}
                        />
                      </button>
                    </div>
                    <div className="text-xs mt-0.5" style={{ color: "var(--theme-popup-label)" }}>
                      Smooth candle data with Heikin-Ashi before AI analysis
                    </div>
                  </div>

                  {/* AI Provider dropdown */}
                  <div className="mb-3">
                    <div className="flex items-center justify-between mb-1">
                      <div className="relative flex items-center gap-1.5">
                        <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>AI Provider</label>
                        <button
                          type="button"
                          onClick={() => setIsProviderInfoOpen((prev) => !prev)}
                          className="flex h-5 w-5 items-center justify-center rounded-full border text-gray-500 hover:text-gray-700"
                          style={{ borderColor: "var(--theme-popup-field-border)" }}
                          aria-label="AI Provider info"
                        >
                          <HelpCircle className="h-3 w-3" />
                        </button>
                        {isProviderInfoOpen && (
                          <div
                            data-tooltip
                            className="absolute left-0 top-7 w-60 rounded-md p-2 shadow-lg"
                            style={{ zIndex: 9, background: "rgba(0,0,0,0.8)", color: "#fff", fontSize: "11px", lineHeight: "18px" }}
                          >
                            Local V1/V2: free rule-based engines, no API key needed. Groq is free and fast. Claude Haiku is paid but offers strong reasoning quality.
                          </div>
                        )}
                      </div>
                      {aiProvider !== "local" && aiProvider !== "local_v2" && aiProvider !== "local_v3" && aiProvider !== "local_v4" && (
                        <a
                          href={aiProvider === "claude" ? "https://console.anthropic.com/settings/keys" : aiProvider === "aicredits" ? "https://aicredits.in/dashboard/keys" : aiProvider === "indos" ? "https://indos.tech/keys" : aiProvider === "sarvam" ? "https://indus.sarvam.ai" : "https://console.groq.com/keys"}
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs underline font-semibold"
                          style={{ color: "var(--theme-accent-gold, var(--theme-popup-border))" }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          Get API key ↗
                        </a>
                      )}
                    </div>
                    <select
                      value={isLocalEngine ? "local" : aiProvider}
                      onChange={(e) => {
                        const p = e.target.value;
                        const patch: { provider: string; model?: string } = { provider: p === "local" && isLocalEngine ? aiProvider : p };
                        const groqModels = ["openai/gpt-oss-120b"];
                        const aicModels = ["deepseek/deepseek-chat", "anthropic/claude-haiku-4.5"];
                        const indosModels = ["gemini/gemini-3.5-flash-lite", "openrouter/meta-llama/llama-4-scout", "deepseek/deepseek-v4-flash"];
                        const sarvamModels = ["sarvam-105b", "deepseekv4.1-flash-1017", "glm5.3-flash", "gemma4"];
                        if (p === "groq" && !groqModels.includes(aiModel)) patch.model = groqModels[0];
                        if (p === "aicredits" && !aicModels.includes(aiModel)) patch.model = aicModels[0];
                        if (p === "indos" && !indosModels.includes(aiModel)) patch.model = indosModels[0];
                        if (p === "sarvam" && !sarvamModels.includes(aiModel)) patch.model = sarvamModels[0];
                        updateAiSettings(patch);
                      }}
                      className="w-full h-9 px-3 rounded-lg text-xs"
                      style={{
                        background: "var(--theme-popup-field-bg)",
                        color: "var(--theme-popup-text)",
                        border: "1px solid var(--theme-popup-field-border)",
                        outline: "none",
                      }}
                    >
                      <option value="local" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Dinkan (Local)</option>
                      <option value="groq" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Groq (free)</option>
                      <option value="aicredits" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>AI Credits (paid, INR)</option>
                      <option value="indos" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Indos (₹500 free credits)</option>
                      <option value="sarvam" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Sarvam (₹100 free credits)</option>
                    </select>
                  </div>

                  {/* Dinkan Model dropdown */}
                  {isLocalEngine && (
                  <div className="mb-3">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Choose model</label>
                    </div>
                    <select
                      value={aiProvider}
                      onChange={(e) => updateAiSettings({ provider: e.target.value })}
                      className="w-full h-9 px-3 rounded-lg text-xs"
                      style={{
                        background: "var(--theme-popup-field-bg)",
                        color: "var(--theme-popup-text)",
                        border: "1px solid var(--theme-popup-field-border)",
                        outline: "none",
                      }}
                    >
                      <option value="local" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Dinkan V1 (Rule Engine)</option>
                      <option value="local_v2" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Dinkan V2 (Choppy & Spike Guard)</option>
                      <option value="local_v3" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Dinkan V3 (Swift Trend Sniper)</option>
                      <option value="local_v4" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Dinkan V4 (Choppy Filter)</option>
                    </select>
                  </div>
                  )}

                  {/* Groq Model dropdown */}
                  {aiProvider === "groq" && (
                  <div className="mb-3">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Groq Model</label>
                    </div>
                    <select
                      value={aiModel}
                      onChange={(e) => updateAiSettings({ model: e.target.value })}
                      className="w-full h-9 px-3 rounded-lg text-xs"
                      style={{
                        background: "var(--theme-popup-field-bg)",
                        color: "var(--theme-popup-text)",
                        border: "1px solid var(--theme-popup-field-border)",
                        outline: "none",
                      }}
                    >
                      <option value="openai/gpt-oss-120b" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>GPT OSS 120B — highest quality (recommended)</option>
                    </select>
                  </div>
                  )}

                  {/* AI Credits Model dropdown */}
                  {aiProvider === "aicredits" && (
                  <div className="mb-3">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>AI Credits Model</label>
                    </div>
                    <select
                      value={aiModel}
                      onChange={(e) => updateAiSettings({ model: e.target.value })}
                      className="w-full h-9 px-3 rounded-lg text-xs"
                      style={{
                        background: "var(--theme-popup-field-bg)",
                        color: "var(--theme-popup-text)",
                        border: "1px solid var(--theme-popup-field-border)",
                        outline: "none",
                      }}
                    >
                      <option value="deepseek/deepseek-chat" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>DeepSeek V3 — cheapest, recommended</option>
                      <option value="anthropic/claude-haiku-4.5" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Claude Haiku 4.5 — premium</option>
                    </select>
                  </div>
                  )}

                  {/* Indos Model dropdown */}
                  {aiProvider === "indos" && (
                  <div className="mb-3">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Indos Model</label>
                    </div>
                    <select
                      value={aiModel}
                      onChange={(e) => updateAiSettings({ model: e.target.value })}
                      className="w-full h-9 px-3 rounded-lg text-xs"
                      style={{
                        background: "var(--theme-popup-field-bg)",
                        color: "var(--theme-popup-text)",
                        border: "1px solid var(--theme-popup-field-border)",
                        outline: "none",
                      }}
                    >
                      
                      <option value="gemini/gemini-3.5-flash-lite" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Gemini 3.5 Flash Lite — recommended</option>
                      <option value="openrouter/meta-llama/llama-4-scout" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Llama 4 Scout — lowest price</option>
                      <option value="deepseek/deepseek-v4-flash" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>DeepSeek V4 Flash — best quality</option>
                    </select>
                  </div>
                  )}

                  {/* Sarvam Model dropdown */}
                  {aiProvider === "sarvam" && (
                  <div className="mb-3">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>Sarvam Model</label>
                    </div>
                    <select
                      value={aiModel}
                      onChange={(e) => updateAiSettings({ model: e.target.value })}
                      className="w-full h-9 px-3 rounded-lg text-xs"
                      style={{
                        background: "var(--theme-popup-field-bg)",
                        color: "var(--theme-popup-text)",
                        border: "1px solid var(--theme-popup-field-border)",
                        outline: "none",
                      }}
                    >
                      <option value="sarvam-105b" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Sarvam 105B — flagship, cheapest</option>
                      <option value="deepseekv4.1-flash-1017" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>DeepSeek V4.1 Flash — open-weight</option>
                      <option value="glm5.3-flash" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>GLM 5.3 Flash — always reasons</option>
                      <option value="gemma4" style={{ background: "var(--theme-popup-bg)", color: "var(--theme-popup-text)" }}>Gemma 4 31B — vision capable</option>
                    </select>
                    {aiModel === "glm5.3-flash" ? (
                      <p className="text-xs font-medium mt-2" style={{ color: "var(--theme-popup-text)" }}>This model always thinks (runs at low)</p>
                    ) : (
                      <div className="flex items-center gap-4 mt-2">
                        <label className="flex items-center gap-1.5 text-xs font-medium cursor-pointer" style={{ color: "var(--theme-popup-text)" }}>
                          <input type="radio" name="aiThinkingPopup" checked={aiSettings.thinkingLevel !== "low"} onChange={() => updateAiSettings({ thinkingLevel: "off" })} />
                          Thinking Off
                        </label>
                        <label className="flex items-center gap-1.5 text-xs font-medium cursor-pointer" style={{ color: "var(--theme-popup-text)" }}>
                          <input type="radio" name="aiThinkingPopup" checked={aiSettings.thinkingLevel === "low"} onChange={() => updateAiSettings({ thinkingLevel: "low" })} />
                          Thinking Low
                        </label>
                      </div>
                    )}
                  </div>
                  )}

                  {/* API Key input */}
                  {aiProvider !== "local" && aiProvider !== "local_v2" && aiProvider !== "local_v3" && aiProvider !== "local_v4" && (
                  <div>
                    <div className="relative flex items-center gap-1.5 mb-1.5">
                      <label className="text-xs font-semibold" style={{ color: "var(--theme-popup-text)" }}>AI API Keys</label>
                      <button
                        type="button"
                        onClick={() => setIsApiKeyInfoOpen((prev) => !prev)}
                        className="flex h-5 w-5 items-center justify-center rounded-full border text-gray-500 hover:text-gray-700"
                        style={{ borderColor: "var(--theme-popup-field-border)" }}
                        aria-label="API Key info"
                      >
                        <HelpCircle className="h-3 w-3" />
                      </button>
                      {isApiKeyInfoOpen && (
                        <div
                          data-tooltip
                          className="absolute left-0 top-7 w-60 rounded-md p-2 shadow-lg"
                          style={{ zIndex: 9, background: "rgba(0,0,0,0.8)", color: "#fff", fontSize: "11px", lineHeight: "18px" }}
                        >
                          Your API keys are stored locally. One key per line. Get them from the provider console. Multiple keys are rotated automatically to increase rate limits.
                        </div>
                      )}
                    </div>
                    <textarea
                      value={aiApiKey}
                      onChange={(e) => updateAiSettings({ apiKey: e.target.value })}
                      placeholder={`Paste your ${aiProvider === "claude" ? "Claude" : aiProvider === "aicredits" ? "AI Credits" : aiProvider === "indos" ? "Indos" : aiProvider === "sarvam" ? "Sarvam" : "Groq"} API key(s) here — one per line`}
                      rows={3}
                      className="w-full px-3 py-2 rounded-lg text-xs resize-vertical"
                      style={{
                        background: "var(--theme-popup-field-bg)",
                        color: "var(--theme-popup-text)",
                        border: "1px solid var(--theme-popup-field-border)",
                        outline: "none",
                        fontFamily: "monospace",
                      }}
                    />
                    {/* Test connection status */}
                    {aiTestStatus === "testing" && (
                      <div className="text-xs mt-1.5" style={{ color: "var(--theme-popup-label)" }}>
                        <Loader2 className="w-3 h-3 inline animate-spin mr-1" />
                        Testing connection...
                      </div>
                    )}
                    {aiTestStatus === "connected" && (
                      <div className="text-xs mt-1.5" style={{ color: "var(--theme-status-success)" }}>
                        ✓ Connected
                      </div>
                    )}
                    {aiTestStatus === "failed" && (
                      <div className="text-xs mt-1.5" style={{ color: "#ef4444" }}>
                        ✗ {aiTestError}
                      </div>
                    )}
                  </div>
                  )}
                </div>
              )}
            </div>

            {/* Separator */}
            <div className="my-6" style={{ borderTop: "1px solid var(--theme-popup-field-border)" }}></div>

            {/* TEMP AI TESTING section */}
            <div className="mb-5">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <FlaskConical size={18} style={{ color: "#a855f7" }} />
                  <h3 className="text-sm font-bold" style={{ color: "var(--theme-popup-text)" }}>TEMP AI Testing</h3>
                  <span className="text-xs px-1.5 py-0.5 rounded" style={{ background: "rgba(168,85,247,0.15)", color: "#a855f7", fontSize: "10px" }}>TEMP</span>
                </div>
                <button
                  type="button"
                  onClick={() => setTempTestingEnabled(!tempTestingEnabled)}
                  style={{
                    width: 44,
                    height: 24,
                    borderRadius: 12,
                    background: tempTestingEnabled ? "#a855f7" : "var(--theme-popup-field-border)",
                    position: "relative",
                    transition: "background 0.2s",
                    border: "none",
                    cursor: "pointer",
                  }}
                >
                  <span
                    style={{
                      position: "absolute",
                      top: 3,
                      left: tempTestingEnabled ? 23 : 3,
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      background: "#fff",
                      transition: "left 0.2s",
                      boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                    }}
                  />
                </button>
              </div>

              {tempTestingEnabled && (
                <>

              <div className="text-xs mb-3" style={{ color: "var(--theme-popup-label)" }}>
                Paste candle data (CSV format: time,open,high,low,close[,volume]) to test AI analysis without live market.
              </div>

              {/* Candle data textarea */}
              <div className="mb-3">
                <label className="text-xs font-semibold mb-1 block" style={{ color: "var(--theme-popup-label)" }}>
                  Candle Data (paste from your OHLC file — last {aiCandlesCount} will be used)
                </label>
                <textarea
                  value={tempCandleText}
                  onChange={(e) => setTempCandleText(e.target.value)}
                  placeholder={"time,open,high,low,close,volume\n09:15,307.55,320.35,290,291.05,245\n09:16,286.6,287.75,275,275.4,256\n..."}
                  rows={8}
                  className="w-full p-3 rounded-lg text-xs font-mono"
                  style={{
                    background: "var(--theme-popup-field-bg)",
                    border: "1px solid var(--theme-popup-field-border)",
                    color: "var(--theme-popup-text)",
                    resize: "vertical",
                    minHeight: "120px",
                  }}
                />
                <div className="text-xs mt-1" style={{ color: "var(--theme-popup-label)" }}>
                  {tempCandleText.trim() ? `${tempCandleText.trim().split("\n").filter((l) => l.trim() && !l.toLowerCase().startsWith("time,") && !l.toLowerCase().startsWith("date,")).length} lines detected` : "No data pasted yet"}
                </div>
              </div>

              {/* Submit button */}
              <button
                type="button"
                disabled={tempStatus === "testing" || !tempCandleText.trim()}
                onClick={async () => {
                  setTempStatus("testing");
                  setTempResult(null);
                  try {
                    const res = await fetch("/next-api/ai/TEMP_analyze-test", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ candleText: tempCandleText, apiKey: aiApiKey.split("\n").map((k) => k.trim()).filter(Boolean)[0] || aiApiKey }),
                    });
                    const data = await res.json();
                    if (data.error) {
                      setTempStatus("error");
                      setTempResult({ parsed: null, rawResponse: "", candleCount: 0, usedCount: 0, error: data.error });
                    } else {
                      setTempStatus("done");
                      setTempResult(data);
                    }
                  } catch {
                    setTempStatus("error");
                    setTempResult({ parsed: null, rawResponse: "", candleCount: 0, usedCount: 0, error: "Cannot reach server" });
                  }
                }}
                className="w-full h-9 rounded-lg text-xs font-semibold flex items-center justify-center gap-2"
                style={{
                  background: tempStatus === "testing" ? "var(--theme-popup-field-border)" : "#a855f7",
                  color: "#fff",
                  border: "none",
                  cursor: tempStatus === "testing" || !tempCandleText.trim() ? "not-allowed" : "pointer",
                  opacity: tempStatus === "testing" || !tempCandleText.trim() ? 0.6 : 1,
                }}
              >
                {tempStatus === "testing" ? (
                  <><Loader2 className="w-3.5 h-3.5 animate-spin" /> Analyzing...</>
                ) : (
                  <><FlaskConical className="w-3.5 h-3.5" /> {(aiProvider === "local" || aiProvider === "local_v2" || aiProvider === "local_v3" || aiProvider === "local_v4") ? "Analyze" : "Send to AI"}</>
                )}
              </button>

              {/* Results */}
              {tempStatus === "error" && tempResult?.error && (
                <div className="mt-3 p-3 rounded-lg text-xs" style={{ background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.25)", color: "#ef4444" }}>
                  {tempResult.error}
                </div>
              )}

              {tempStatus === "done" && tempResult && (
                <div className="mt-3 space-y-3">
                  {/* Parsed result */}
                  {tempResult.parsed && (
                    <div className="p-3 rounded-lg" style={{ background: "rgba(168,85,247,0.06)", border: "1px solid rgba(168,85,247,0.2)" }}>
                      <div className="text-xs font-bold mb-2" style={{ color: "#a855f7" }}>AI Response</div>
                      <div className="space-y-1 text-xs" style={{ color: "var(--theme-popup-text)" }}>
                        <div><span style={{ color: "var(--theme-popup-label)" }}>Regime:</span> <span style={{ fontWeight: 600, color: tempResult.parsed.marketRegime === "UPWARDS" ? "#22c55e" : tempResult.parsed.marketRegime === "SIDEWAYS" ? "#f59e0b" : (tempResult.parsed.marketRegime === "CHOPPY" || tempResult.parsed.marketRegime === "CHOP") ? "#ec4899" : tempResult.parsed.marketRegime === "TRADEABLE" ? "#06b6d4" : "#ef4444" }}>{tempResult.parsed.marketRegime}</span></div>
                        <div><span style={{ color: "var(--theme-popup-label)" }}>Block Entry:</span> {String(tempResult.parsed.blockEntry)}</div>
                        <div><span style={{ color: "var(--theme-popup-label)" }}>Suggest Exit:</span> {String(tempResult.parsed.suggestExit)}</div>
                        <div><span style={{ color: "var(--theme-popup-label)" }}>Confidence:</span> <span style={{ fontWeight: 600 }}>{tempResult.parsed.confidence}%</span></div>
                        <div><span style={{ color: "var(--theme-popup-label)" }}>Reason:</span> {tempResult.parsed.reason}</div>
                        {tempResult.parsed.rangeHigh != null && <div><span style={{ color: "var(--theme-popup-label)" }}>Range High:</span> {tempResult.parsed.rangeHigh}</div>}
                        {tempResult.parsed.rangeLow != null && <div><span style={{ color: "var(--theme-popup-label)" }}>Range Low:</span> {tempResult.parsed.rangeLow}</div>}
                      </div>
                    </div>
                  )}

                  {/* Rule breakdown (local engine only) */}
                  {tempResult.ruleBreakdown && tempResult.ruleBreakdown.length > 0 && (
                    <div className="p-3 rounded-lg" style={{ background: "rgba(168,85,247,0.06)", border: "1px solid rgba(168,85,247,0.2)" }}>
                      <div className="text-xs font-bold mb-2" style={{ color: "#a855f7" }}>Rule Breakdown</div>
                      <div className="space-y-1 text-xs" style={{ color: "var(--theme-popup-text)" }}>
                        {tempResult.ruleBreakdown.map((rule, i) => (
                          <div key={i} className="flex items-center gap-2">
                            <span style={{ width: 8, height: 8, borderRadius: "50%", flexShrink: 0, background: rule.triggered ? "#22c55e" : "var(--theme-popup-field-border)" }} />
                            <span style={{ color: "var(--theme-popup-label)", minWidth: 140 }}>{rule.name}</span>
                            <span style={{ fontWeight: 600 }}>{rule.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Meta */}
                  <div className="text-xs" style={{ color: "var(--theme-popup-label)" }}>
                    Candles parsed: {tempResult.candleCount} | Used: {tempResult.usedCount} | Model: {tempResult.model || "openai/gpt-oss-120b"}
                  </div>


                  {/* Raw response */}
                  <details>
                    <summary className="text-xs cursor-pointer" style={{ color: "var(--theme-popup-label)" }}>Raw AI response</summary>
                    <pre className="mt-2 p-2 rounded text-xs overflow-auto" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)", maxHeight: "200px" }}>
{tempResult.rawResponse}
                    </pre>
                  </details>

                  {/* Prompt sent */}
                  <details>
                    <summary className="text-xs cursor-pointer" style={{ color: "var(--theme-popup-label)" }}>Prompt sent to AI</summary>
                    <pre className="mt-2 p-2 rounded text-xs overflow-auto" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)", maxHeight: "200px" }}>
{tempResult.promptSent || "(not available)"}
                    </pre>
                  </details>
                </div>
              )}
                </>
              )}

              {/* App version */}
              <div className="text-center text-xs mt-2" style={{ color: "var(--theme-popup-label)" }}>
                Version: {APP_VERSION}
              </div>
            </div>
          </>
        )}
        </div>
      </div>
    </div>
  );
}
