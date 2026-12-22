import { useState, useCallback, useRef, useEffect } from "react";

// Shared state in memory for Watchdog & Scalping settings
let sharedWatchdogSettings = {
  watchdogEnabled: false,
  watchdogCheckpoints: [
    { points: 16, breakBelow: 10 },
    { points: 25, breakBelow: 15 },
    { points: 40, breakBelow: 25 },
    { points: 60, breakBelow: 40 },
    { points: 100, breakBelow: 80 },
    { points: 130, breakBelow: 105 },
    { points: 150, breakBelow: 125 },
    { points: 170, breakBelow: 145 },
    { points: 190, breakBelow: 160 },
    { points: 210, breakBelow: 180 },
  ] as Array<{ points: number; breakBelow: number; trailing?: boolean }>,
  watchdogSlEnabled: false,
  watchdogSlPoints: 15,
  watchdogAiSlEnabled: false,
  watchdogAiSlPoints: 10,
  scalpingEnabled: false,
  scalpingMinHealthyBody: 10,
  scalpingTargetPoints: 6,
  scalpingTargetBuffer: 3,
  scalpingSymbols: {} as Record<string, boolean>,
  liveReversalEnabled: true,
  trendScalpEnabled: false,
  scalpingPremiumConfirmPct: 5,
  scalpingMinTargetHoldSec: 10,
  trendScalpHoldSec: 10,
  liveReversalMinHealthyBody: 10,
  liveReversalSlPoints: 8,
  liveReversalSlHoldSec: 80,
  liveReversalRoomMin: 30,
  liveReversalRoomPts: 40,
  pivotZoneWidthAtr: 0.3,
  pivotZoneRoomAtr: 0.4,
  scalpMacdFilter: true,
  trendScalpMinHealthyBody: 10,
  trendScalpSlPoints: 8,
  trendScalpSlHoldSec: 80,
  trendJumpEnabled: false,
  trendJumpMinHealthyBody: 10,
  trendJumpSlPoints: 8,
  trendJumpSlHoldSec: 80,
  trendJumpLiqEnabled: false,
  trendJumpLiqBufUp: 15,
  trendJumpLiqBufDown: 15,
  trendJumpLiqRejExit: 5,
  sumeshEnabled: false,
  sumeshMinBody: 20,
  sumeshMinBody2: 20,
  sumeshTriggerPts: 5,
  sumeshSlPoints: 8,
  sumeshSlHoldSec: 80,
  sumeshLiqEnabled: false,
  sumeshLiqBufUp: 15,
  sumeshLiqBufDown: 15,
  sumeshLiqRejExit: 5,
  sureshEnabled: false,
  sureshMinBody: 20,
  sureshTriggerPts: 5,
  sureshHoldSec: 5,
  sureshMaxSec: 30,
  sureshSlPoints: 8,
  sureshSlHoldSec: 80,
  labheshEnabled: false,
  labheshLookback: 10,
  labheshBreakPts: 5,
  labheshSustainSec: 30,
  labheshSlPoints: 8,
  labheshSlHoldSec: 80,
  labheshLiqEnabled: false,
  labheshLiqBufUp: 15,
  labheshLiqBufDown: 15,
  labheshLiqRejExit: 5,
  burstEnabled: false,
  burstMinBody: 10,
  burstRatePts: 1.5,
  burstRateSec: 1,
  burstNextPts: 5,
  burstSlPoints: 8,
  burstSlHoldSec: 80,
};

// Subscribers to changes
const subscribers = new Set<() => void>();

export function useSharedWatchdogSettings() {
  const [settings, setSettings] = useState(sharedWatchdogSettings);
  const subscriberRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    // Create subscriber function
    const subscriber = () => {
      setSettings({ ...sharedWatchdogSettings });
    };

    subscriberRef.current = subscriber;
    subscribers.add(subscriber);

    return () => {
      if (subscriberRef.current) {
        subscribers.delete(subscriberRef.current);
      }
    };
  }, []);

  const updateSettings = useCallback((updates: Partial<typeof sharedWatchdogSettings>) => {
    sharedWatchdogSettings = { ...sharedWatchdogSettings, ...updates };
    // Notify all subscribers
    subscribers.forEach((subscriber) => subscriber());
  }, []);

  return { settings, updateSettings };
}
