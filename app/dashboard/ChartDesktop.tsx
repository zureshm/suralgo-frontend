"use client";

import { useEffect, useState, useRef, useMemo } from "react";
import { RefreshCw, Loader2, BarChart2, ChevronDown } from "lucide-react";
import { createChart, CandlestickSeries, IChartApi, SeriesMarker, Time, createSeriesMarkers, LineSeries, HistogramSeries, ISeriesApi, ISeriesMarkersPluginApi, IPaneApi } from "lightweight-charts";
import { useTradeStore } from "../store/TradeStore";
import {
  fetchSymbolCandles,
  CandleData,
  SymbolCandles,
  calculateEMA,
  calculateMACD,
  calculateATR,
  hexToRgba,
  shortMaSeries,
  SHORT_MA_TYPES,
  ShortMaType,
  toHeikenAshi,
  calculateUTBot,
  shortUtbotSignals,
  calculateSuperTrend,
  SuperTrendPrimitive,
  calculateSentimentRangeMA,
  SentimentRangeMaPrimitive,
  calculateDailyPivots,
  PivotDayOhlc,
  PivotPointsPrimitive,
  computeLiquiditySwings,
  LiquiditySwingsPrimitive,
  UTBotLabel,
  UTBotLabelsPrimitive,
  toChartTime,
  isWithinMarketHours,
  isValidCandle,
  resampleCandles,
  filterMarketHoursCandles,
} from "@/lib/strategy-chart";

interface NumericFieldProps extends Omit<React.ComponentProps<"input">, "value" | "onChange"> {
  value: number | undefined | null;
  onChange: (val: number) => void;
  fallback?: string;
  allowDecimal?: boolean;
}

function NumericField({ value, onChange, onBlur, fallback = "0", allowDecimal, ...props }: NumericFieldProps) {
  const [local, setLocal] = useState<string>(value != null ? String(value) : "");
  const [prevValue, setPrevValue] = useState(value);

  if (value !== prevValue) {
    setLocal(value != null ? String(value) : "");
    setPrevValue(value);
  }
  return (
    <input
      {...props}
      type="text"
      inputMode={allowDecimal ? "decimal" : "numeric"}
      pattern={allowDecimal ? "[0-9.]*" : "[0-9]*"}
      value={local}
      onChange={(e) => {
        let cleaned = e.target.value.replace(allowDecimal ? /[^\d.]/g : /\D/g, "");
        if (allowDecimal) cleaned = cleaned.replace(/(\..*)\./g, "$1");
        setLocal(cleaned);
        const num = Number(cleaned);
        if (cleaned === "") onChange(0);
        else if (Number.isFinite(num)) onChange(num);
      }}
      onBlur={(e: React.FocusEvent<HTMLInputElement>) => {
        if (!e.target.value) {
          setLocal(fallback);
          onChange(Number(fallback));
        }
        onBlur?.(e);
      }}
    />
  );
}

// Dropdown wrapper for indicator controls — groups checkboxes/inputs behind a
// single toolbar button. enabledCount shows e.g. "UTBOT (2)". Closes on
// outside mousedown.
function IndicatorMenu({ label, enabledCount, children }: { label: string; enabledCount: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1 px-2.5 h-6 rounded text-[10px] font-bold"
        style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
      >
        {label} ({enabledCount})
        <ChevronDown size={11} style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform 0.15s" }} />
      </button>
      {open && (
        <div
          className="absolute left-0 top-full mt-1 z-50 rounded-md p-2 flex flex-col gap-1.5 w-max whitespace-nowrap"
          style={{ background: "var(--theme-popup-bg, #1e1e2e)", border: "1px solid var(--theme-popup-field-border)", boxShadow: "0 4px 14px rgba(0,0,0,0.35)" }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:2000";
const NIFTY50_WS_URL = process.env.NEXT_PUBLIC_NIFTY50_WS_URL || API_BASE_URL.replace(/^http/, "ws") + "/ws/nifty50";
// REST + history resolve off API_BASE_URL, not the WS URL — deployed setups
// proxy the feed under /api while the WS path has its own route, so deriving
// REST from the WS URL 404s (e.g. duckdns/api vs duckdns/ws).
const NIFTY50_REST_URL = process.env.NEXT_PUBLIC_NIFTY50_REST_URL ||
  API_BASE_URL + "/nifty50-candles";
const NIFTY50_HISTORY_URL = NIFTY50_REST_URL.replace(/\/nifty50-candles$/, "/nifty50-history");

// Candle palettes — bound (index-signal) symbols render cyan/pink so the
// FAKE stream is visually distinct from real option candles.
const REAL_CANDLE_COLORS = {
  upColor: "#0ad125",
  downColor: "#ea3434",
  borderUpColor: "#0ad125",
  borderDownColor: "#ea3434",
  wickUpColor: "#0ad125",
  wickDownColor: "#ea3434",
};
const FAKE_CANDLE_COLORS = {
  upColor: "#22d3ee",
  downColor: "#ec4899",
  borderUpColor: "#22d3ee",
  borderDownColor: "#ec4899",
  wickUpColor: "#22d3ee",
  wickDownColor: "#ec4899",
};

type Nifty50CandleData = {
  completedCandles: CandleData[];
  currentCandle: CandleData | null;
};

// Ctrl+wheel / right-drag+wheel zoom helper — plain wheel scrolls the page
// (chart wheel handlers are disabled via handleScroll/handleScale).
// e.buttons bit 1 (value 2) = right button held during the wheel event.
function attachCtrlWheelZoom(chart: IChartApi, container: HTMLDivElement) {
  let rightDragged = false;
  const onWheel = (e: WheelEvent) => {
    if (!e.ctrlKey && !(e.buttons & 2)) return;
    e.preventDefault();
    if (e.buttons & 2) rightDragged = true;
    const ts = chart.timeScale();
    const spacing = ts.options().barSpacing;
    ts.applyOptions({ barSpacing: Math.min(100, Math.max(1, e.deltaY < 0 ? spacing * 1.15 : spacing / 1.15)) });
  };
  const onContextMenu = (e: MouseEvent) => {
    if (rightDragged) {
      e.preventDefault();
      rightDragged = false;
    }
  };
  container.addEventListener("wheel", onWheel, { passive: false });
  container.addEventListener("contextmenu", onContextMenu);
}

function attachCandleTooltip(chart: IChartApi, series: ISeriesApi<"Candlestick">, container: HTMLDivElement) {
  chart.subscribeCrosshairMove((param) => {
    const d = param.seriesData?.get(series) as { open: number; high: number; low: number; close: number } | undefined;
    if (!param.time || !d) {
      container.removeAttribute("title");
      return;
    }
    const height = d.high - d.low;
    const body = Math.abs(d.close - d.open);
    container.title = `O ${d.open.toFixed(2)}  H ${d.high.toFixed(2)}  L ${d.low.toFixed(2)}  C ${d.close.toFixed(2)} | Height ${height.toFixed(1)} | Body ${body.toFixed(1)}`;
  });
}

export default function ChartDesktop() {
  const { activeTrades, waitingTrades, niftySignalBindings } = useTradeStore();
  const [symbolCandles, setSymbolCandles] = useState<SymbolCandles>({});
  const [, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [spinning, setSpinning] = useState(false);
  const chartRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const chartInstances = useRef<Record<string, IChartApi>>({});
  type MacdRefs = { pane: IPaneApi<Time>; hist: ISeriesApi<"Histogram">; macd: ISeriesApi<"Line">; signal: ISeriesApi<"Line"> } | null;
  type AtrRefs = { pane: IPaneApi<Time>; atr: ISeriesApi<"Line"> } | null;
  const seriesInstances = useRef<Record<string, { main: ISeriesApi<"Candlestick">; ema1: ISeriesApi<"Line">; ema2: ISeriesApi<"Line">; se1: ISeriesApi<"Line">; se2: ISeriesApi<"Line">; markerPlugin: ISeriesMarkersPluginApi<Time>; labelPlugin: UTBotLabelsPrimitive; st1Plugin: SuperTrendPrimitive; st2Plugin: SuperTrendPrimitive; srmaPlugin: SentimentRangeMaPrimitive; pivotPlugin: PivotPointsPrimitive; lsPlugin: LiquiditySwingsPrimitive; macd: MacdRefs; atr: AtrRefs }>>({});
  const observers = useRef<Record<string, ResizeObserver>>({});

  // Nifty50 live chart state
  const [nifty50Data, setNifty50Data] = useState<Nifty50CandleData>({ completedCandles: [], currentCandle: null });
  const [niftyHistory, setNiftyHistory] = useState<CandleData[]>([]);
  const [nifty50Connected, setNifty50Connected] = useState(false);
  const nifty50ChartRef = useRef<HTMLDivElement | null>(null);
  const nifty50ChartInstance = useRef<IChartApi | null>(null);
  const nifty50SeriesInstance = useRef<{ main: ISeriesApi<"Candlestick">; ema1: ISeriesApi<"Line">; ema2: ISeriesApi<"Line">; se1: ISeriesApi<"Line">; se2: ISeriesApi<"Line">; labelPlugin: UTBotLabelsPrimitive; st1Plugin: SuperTrendPrimitive; st2Plugin: SuperTrendPrimitive; srmaPlugin: SentimentRangeMaPrimitive; pivotPlugin: PivotPointsPrimitive; lsPlugin: LiquiditySwingsPrimitive; macd: MacdRefs; atr: AtrRefs } | null>(null);
  // Per-chart day-OHLC accumulation so dropped history can't shift pivot levels.
  const niftyPivotDays = useRef<Map<number, PivotDayOhlc>>(new Map());
  const symbolPivotDays = useRef<Record<string, Map<number, PivotDayOhlc>>>({});
  const nifty50Observer = useRef<ResizeObserver | null>(null);

  // Indicators state
  const [ema1Enabled, setEma1Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_ema1_enabled");
      return saved !== null ? saved === "true" : true;
    }
    return true;
  });
  const [ema1Period, setEma1Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_ema1_period");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [ema2Enabled, setEma2Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_ema2_enabled");
      return saved !== null ? saved === "true" : true;
    }
    return true;
  });
  const [ema2Period, setEma2Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_ema2_period");
      return saved !== null ? parseInt(saved, 10) : 30;
    }
    return 30;
  });
  const [ema1Color, setEma1Color] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_ema1_color")) || "#2563eb");
  const [ema2Color, setEma2Color] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_ema2_color")) || "#f97316");

  // UTBot states
  const [utbot1Enabled, setUtbot1Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot1_enabled");
      return saved !== null ? saved === "true" : true;
    }
    return true;
  });
  const [utbot1Key, setUtbot1Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot1_key");
      return saved !== null ? parseFloat(saved) : 1;
    }
    return 1;
  });
  const [utbot1Atr, setUtbot1Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot1_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });

  const [utbot2Enabled, setUtbot2Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot2_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [utbot2Key, setUtbot2Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot2_key");
      return saved !== null ? parseFloat(saved) : 2;
    }
    return 2;
  });
  const [utbot2Atr, setUtbot2Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot2_atr");
      return saved !== null ? parseInt(saved, 10) : 300;
    }
    return 300;
  });

  const [utbot3Enabled, setUtbot3Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot3_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [utbot3Key, setUtbot3Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot3_key");
      return saved !== null ? parseFloat(saved) : 2;
    }
    return 2;
  });
  const [utbot3Atr, setUtbot3Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot3_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });

  const [utbot4Enabled, setUtbot4Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot4_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [utbot4Key, setUtbot4Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot4_key");
      return saved !== null ? parseFloat(saved) : 3;
    }
    return 3;
  });
  const [utbot4Atr, setUtbot4Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot4_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });

  const [utbot5Enabled, setUtbot5Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot5_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [utbot5Key, setUtbot5Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot5_key");
      return saved !== null ? parseFloat(saved) : 4;
    }
    return 4;
  });
  const [utbot5Atr, setUtbot5Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_utbot5_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });

  const [utbot1BuyColor, setUtbot1BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot1_buy_color")) || "#a855f7");
  const [utbot1SellColor, setUtbot1SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot1_sell_color")) || "#fbbf24");
  const [utbot2BuyColor, setUtbot2BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot2_buy_color")) || "#06b6d4");
  const [utbot2SellColor, setUtbot2SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot2_sell_color")) || "#f472b6");
  const [utbot3BuyColor, setUtbot3BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot3_buy_color")) || "#16a34a");
  const [utbot3SellColor, setUtbot3SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot3_sell_color")) || "#dc2626");
  const [utbot4BuyColor, setUtbot4BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot4_buy_color")) || "#2563eb");
  const [utbot4SellColor, setUtbot4SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot4_sell_color")) || "#daa520");
  const [utbot5BuyColor, setUtbot5BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot5_buy_color")) || "#005050");
  const [utbot5SellColor, setUtbot5SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_utbot5_sell_color")) || "#8b0000");

  const [st1Enabled, setSt1Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_st1_enabled");
      return saved !== null ? saved === "true" : true;
    }
    return true;
  });
  const [st1Period, setSt1Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_st1_period");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [st1Mult, setSt1Mult] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_st1_mult");
      return saved !== null ? parseFloat(saved) : 3;
    }
    return 3;
  });
  const [st2Enabled, setSt2Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_st2_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [st2Period, setSt2Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_st2_period");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [st2Mult, setSt2Mult] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_st2_mult");
      return saved !== null ? parseFloat(saved) : 3;
    }
    return 3;
  });

  const [st1UpColor, setSt1UpColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_st1_up_color")) || "#16a34a");
  const [st1DownColor, setSt1DownColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_st1_down_color")) || "#dc2626");
  const [st2UpColor, setSt2UpColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_st2_up_color")) || "#059669");
  const [st2DownColor, setSt2DownColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_st2_down_color")) || "#e11d48");

  const [seEnabled, setSeEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_se_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [se1Period, setSe1Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_se1_period");
      return saved !== null ? parseInt(saved, 10) : 4;
    }
    return 4;
  });
  const [se2Period, setSe2Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_se2_period");
      return saved !== null ? parseInt(saved, 10) : 8;
    }
    return 8;
  });
  const [seTime, setSeTime] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("nifty_se_time") || "";
    }
    return "";
  });
  const [seCount, setSeCount] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_se_count");
      return saved !== null ? parseInt(saved, 10) : 30;
    }
    return 30;
  });
  const [seMaType, setSeMaType] = useState<ShortMaType>(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_se_matype");
      return SHORT_MA_TYPES.some((t) => t.value === saved) ? (saved as ShortMaType) : "hma";
    }
    return "hma";
  });
  const [se1Color, setSe1Color] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("nifty_se1_color") || "#1d4ed8";
    }
    return "#1d4ed8";
  });
  const [se2Color, setSe2Color] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("nifty_se2_color") || "#db2777";
    }
    return "#db2777";
  });

  const [su1Enabled, setSu1Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_su1_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [su1Key, setSu1Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_su1_key");
      return saved !== null ? parseFloat(saved) : 0.5;
    }
    return 0.5;
  });
  const [su1Atr, setSu1Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_su1_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [su1BuyColor, setSu1BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_su1_buy_color")) || "#0ea5e9");
  const [su1SellColor, setSu1SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_su1_sell_color")) || "#f97316");
  const [su2Enabled, setSu2Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_su2_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [su2Key, setSu2Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_su2_key");
      return saved !== null ? parseFloat(saved) : 0.75;
    }
    return 0.75;
  });
  const [su2Atr, setSu2Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_su2_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [su2BuyColor, setSu2BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_su2_buy_color")) || "#84cc16");
  const [su2SellColor, setSu2SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_su2_sell_color")) || "#e879f9");
  const [suTime, setSuTime] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("nifty_su_time") || "";
    }
    return "";
  });
  const [suCount, setSuCount] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_su_count");
      return saved !== null ? parseInt(saved, 10) : 30;
    }
    return 30;
  });

  const [srmaEnabled, setSrmaEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_srma_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [srmaLength, setSrmaLength] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_srma_length");
      return saved !== null ? parseInt(saved, 10) : 20;
    }
    return 20;
  });
  const [srmaTrig, setSrmaTrig] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_srma_trig");
      return saved !== null ? parseInt(saved, 10) : 4;
    }
    return 4;
  });
  const [srmaAtr, setSrmaAtr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_srma_atr");
      return saved !== null ? parseInt(saved, 10) : 200;
    }
    return 200;
  });
  const [srmaMult, setSrmaMult] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_srma_mult");
      return saved !== null ? parseFloat(saved) : 6;
    }
    return 6;
  });
  const [srmaRange, setSrmaRange] = useState<"body" | "wick">(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_srma_range");
      return saved === "wick" ? "wick" : "body";
    }
    return "body";
  });
  const [srmaColorStyle, setSrmaColorStyle] = useState<"direction" | "cross" | "solid">(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_srma_colorstyle");
      return saved === "cross" || saved === "solid" ? saved : "direction";
    }
    return "direction";
  });
  const [srmaBullColor, setSrmaBullColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_srma_bull_color")) || "#21ff78");
  const [srmaBearColor, setSrmaBearColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_srma_bear_color")) || "#ff2121");
  const [srmaNeutralColor, setSrmaNeutralColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_srma_neutral_color")) || "#898989");

  const [macdEnabled, setMacdEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_macd_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [macdFast, setMacdFast] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_macd_fast");
      return saved !== null ? parseInt(saved, 10) : 12;
    }
    return 12;
  });
  const [macdSlow, setMacdSlow] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_macd_slow");
      return saved !== null ? parseInt(saved, 10) : 26;
    }
    return 26;
  });
  const [macdSignal, setMacdSignal] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_macd_signal");
      return saved !== null ? parseInt(saved, 10) : 9;
    }
    return 9;
  });
  const [macdLineColor, setMacdLineColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_macd_line_color")) || "#2962ff");
  const [macdSignalColor, setMacdSignalColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_macd_signal_color")) || "#ff6d00");
  const [macdHistUpColor, setMacdHistUpColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_macd_hist_up_color")) || "#26a69a");
  const [macdHistDownColor, setMacdHistDownColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_macd_hist_down_color")) || "#ef5350");

  const [heikenAshi, setHeikenAshi] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("strategy_heiken_ashi") === "true";
    }
    return false;
  });

  const [niftyHeikenAshi, setNiftyHeikenAshi] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("nifty_heiken_ashi") === "true";
    }
    return false;
  });

  const [niftyTf, setNiftyTf] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = Number(localStorage.getItem("nifty_timeframe"));
      return [1, 3, 5, 10, 15].includes(saved) ? saved : 1;
    }
    return 1;
  });

  const [sEma1Enabled, setSEma1Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_ema1_enabled");
      return saved !== null ? saved === "true" : true;
    }
    return true;
  });
  const [sEma1Period, setSEma1Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_ema1_period");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [sEma2Enabled, setSEma2Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_ema2_enabled");
      return saved !== null ? saved === "true" : true;
    }
    return true;
  });
  const [sEma2Period, setSEma2Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_ema2_period");
      return saved !== null ? parseInt(saved, 10) : 20;
    }
    return 20;
  });
  const [sEma1Color, setSEma1Color] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_ema1_color")) || "#5488fa");
  const [sEma2Color, setSEma2Color] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_ema2_color")) || "#ffd932");
  const [sUtbot1Enabled, setSUtbot1Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot1_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sUtbot1Key, setSUtbot1Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot1_key");
      return saved !== null ? parseFloat(saved) : 1;
    }
    return 1;
  });
  const [sUtbot1Atr, setSUtbot1Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot1_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [sUtbot2Enabled, setSUtbot2Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot2_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sUtbot2Key, setSUtbot2Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot2_key");
      return saved !== null ? parseFloat(saved) : 2;
    }
    return 2;
  });
  const [sUtbot2Atr, setSUtbot2Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot2_atr");
      return saved !== null ? parseInt(saved, 10) : 300;
    }
    return 300;
  });
  const [sUtbot3Enabled, setSUtbot3Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot3_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sUtbot3Key, setSUtbot3Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot3_key");
      return saved !== null ? parseFloat(saved) : 2;
    }
    return 2;
  });
  const [sUtbot3Atr, setSUtbot3Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot3_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [sUtbot4Enabled, setSUtbot4Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot4_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sUtbot4Key, setSUtbot4Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot4_key");
      return saved !== null ? parseFloat(saved) : 3;
    }
    return 3;
  });
  const [sUtbot4Atr, setSUtbot4Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot4_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [sUtbot5Enabled, setSUtbot5Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot5_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sUtbot5Key, setSUtbot5Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot5_key");
      return saved !== null ? parseFloat(saved) : 4;
    }
    return 4;
  });
  const [sUtbot5Atr, setSUtbot5Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_utbot5_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });

  const [sUtbot1BuyColor, setSUtbot1BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot1_buy_color")) || "#a855f7");
  const [sUtbot1SellColor, setSUtbot1SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot1_sell_color")) || "#fbbf24");
  const [sUtbot2BuyColor, setSUtbot2BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot2_buy_color")) || "#06b6d4");
  const [sUtbot2SellColor, setSUtbot2SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot2_sell_color")) || "#f472b6");
  const [sUtbot3BuyColor, setSUtbot3BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot3_buy_color")) || "#16a34a");
  const [sUtbot3SellColor, setSUtbot3SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot3_sell_color")) || "#dc2626");
  const [sUtbot4BuyColor, setSUtbot4BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot4_buy_color")) || "#2563eb");
  const [sUtbot4SellColor, setSUtbot4SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot4_sell_color")) || "#daa520");
  const [sUtbot5BuyColor, setSUtbot5BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot5_buy_color")) || "#005050");
  const [sUtbot5SellColor, setSUtbot5SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_utbot5_sell_color")) || "#8b0000");

  const [sSt1Enabled, setSSt1Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_st1_enabled");
      return saved !== null ? saved === "true" : true;
    }
    return true;
  });
  const [sSt1Period, setSSt1Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_st1_period");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [sSt1Mult, setSSt1Mult] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_st1_mult");
      return saved !== null ? parseFloat(saved) : 3;
    }
    return 3;
  });
  const [sSt2Enabled, setSSt2Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_st2_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sSt2Period, setSSt2Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_st2_period");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [sSt2Mult, setSSt2Mult] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_st2_mult");
      return saved !== null ? parseFloat(saved) : 3;
    }
    return 3;
  });

  const [sSt1UpColor, setSSt1UpColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_st1_up_color")) || "#16a34a");
  const [sSt1DownColor, setSSt1DownColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_st1_down_color")) || "#dc2626");
  const [sSt2UpColor, setSSt2UpColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_st2_up_color")) || "#059669");
  const [sSt2DownColor, setSSt2DownColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_st2_down_color")) || "#e11d48");

  const [sSeEnabled, setSSeEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_se_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sSe1Period, setSSe1Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_se1_period");
      return saved !== null ? parseInt(saved, 10) : 4;
    }
    return 4;
  });
  const [sSe2Period, setSSe2Period] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_se2_period");
      return saved !== null ? parseInt(saved, 10) : 8;
    }
    return 8;
  });
  const [sSeTime, setSSeTime] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("strategy_se_time") || "";
    }
    return "";
  });
  const [sSeCount, setSSeCount] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_se_count");
      return saved !== null ? parseInt(saved, 10) : 30;
    }
    return 30;
  });
  const [sSeMaType, setSSeMaType] = useState<ShortMaType>(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_se_matype");
      return SHORT_MA_TYPES.some((t) => t.value === saved) ? (saved as ShortMaType) : "hma";
    }
    return "hma";
  });
  const [sSe1Color, setSSe1Color] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("strategy_se1_color") || "#1d4ed8";
    }
    return "#1d4ed8";
  });
  const [sSe2Color, setSSe2Color] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("strategy_se2_color") || "#db2777";
    }
    return "#db2777";
  });

  const [sSu1Enabled, setSSu1Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_su1_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sSu1Key, setSSu1Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_su1_key");
      return saved !== null ? parseFloat(saved) : 0.5;
    }
    return 0.5;
  });
  const [sSu1Atr, setSSu1Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_su1_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [sSu1BuyColor, setSSu1BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_su1_buy_color")) || "#0ea5e9");
  const [sSu1SellColor, setSSu1SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_su1_sell_color")) || "#f97316");
  const [sSu2Enabled, setSSu2Enabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_su2_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sSu2Key, setSSu2Key] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_su2_key");
      return saved !== null ? parseFloat(saved) : 0.75;
    }
    return 0.75;
  });
  const [sSu2Atr, setSSu2Atr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_su2_atr");
      return saved !== null ? parseInt(saved, 10) : 10;
    }
    return 10;
  });
  const [sSu2BuyColor, setSSu2BuyColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_su2_buy_color")) || "#84cc16");
  const [sSu2SellColor, setSSu2SellColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_su2_sell_color")) || "#e879f9");
  const [sSuTime, setSSuTime] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("strategy_su_time") || "";
    }
    return "";
  });
  const [sSuCount, setSSuCount] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_su_count");
      return saved !== null ? parseInt(saved, 10) : 30;
    }
    return 30;
  });

  const [sSrmaEnabled, setSSrmaEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_srma_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sSrmaLength, setSSrmaLength] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_srma_length");
      return saved !== null ? parseInt(saved, 10) : 20;
    }
    return 20;
  });
  const [sSrmaTrig, setSSrmaTrig] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_srma_trig");
      return saved !== null ? parseInt(saved, 10) : 4;
    }
    return 4;
  });
  const [sSrmaAtr, setSSrmaAtr] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_srma_atr");
      return saved !== null ? parseInt(saved, 10) : 200;
    }
    return 200;
  });
  const [sSrmaMult, setSSrmaMult] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_srma_mult");
      return saved !== null ? parseFloat(saved) : 6;
    }
    return 6;
  });
  const [sSrmaRange, setSSrmaRange] = useState<"body" | "wick">(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_srma_range");
      return saved === "wick" ? "wick" : "body";
    }
    return "body";
  });
  const [sSrmaColorStyle, setSSrmaColorStyle] = useState<"direction" | "cross" | "solid">(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_srma_colorstyle");
      return saved === "cross" || saved === "solid" ? saved : "direction";
    }
    return "direction";
  });
  const [sSrmaBullColor, setSSrmaBullColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_srma_bull_color")) || "#21ff78");
  const [sSrmaBearColor, setSSrmaBearColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_srma_bear_color")) || "#ff2121");
  const [sSrmaNeutralColor, setSSrmaNeutralColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_srma_neutral_color")) || "#898989");

  const [sMacdEnabled, setSMacdEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_macd_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sMacdFast, setSMacdFast] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_macd_fast");
      return saved !== null ? parseInt(saved, 10) : 12;
    }
    return 12;
  });
  const [sMacdSlow, setSMacdSlow] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_macd_slow");
      return saved !== null ? parseInt(saved, 10) : 26;
    }
    return 26;
  });
  const [sMacdSignal, setSMacdSignal] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_macd_signal");
      return saved !== null ? parseInt(saved, 10) : 9;
    }
    return 9;
  });
  const [sMacdLineColor, setSMacdLineColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_macd_line_color")) || "#2962ff");
  const [sMacdSignalColor, setSMacdSignalColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_macd_signal_color")) || "#ff6d00");
  const [sMacdHistUpColor, setSMacdHistUpColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_macd_hist_up_color")) || "#26a69a");
  const [sMacdHistDownColor, setSMacdHistDownColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_macd_hist_down_color")) || "#ef5350");

  const [pivotEnabled, setPivotEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_pivot_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [pivotPColor, setPivotPColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_pivot_p_color")) || "#2962ff");
  const [pivotRColor, setPivotRColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_pivot_r_color")) || "#dc2626");
  const [pivotSColor, setPivotSColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_pivot_s_color")) || "#16a34a");

  const [sPivotEnabled, setSPivotEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_pivot_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sPivotPColor, setSPivotPColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_pivot_p_color")) || "#2962ff");
  const [sPivotRColor, setSPivotRColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_pivot_r_color")) || "#dc2626");
  const [sPivotSColor, setSPivotSColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_pivot_s_color")) || "#16a34a");
  const [pivotZoneEnabled, setPivotZoneEnabled] = useState(() => typeof window !== "undefined" && localStorage.getItem("nifty_pivot_zone_enabled") === "true");
  const [pivotZoneMult, setPivotZoneMult] = useState(() => {
    const saved = typeof window !== "undefined" ? parseFloat(localStorage.getItem("nifty_pivot_zone_mult") ?? "") : NaN;
    return Number.isFinite(saved) ? saved : 0.3;
  });
  const [sPivotZoneEnabled, setSPivotZoneEnabled] = useState(() => typeof window !== "undefined" && localStorage.getItem("strategy_pivot_zone_enabled") === "true");
  const [sPivotZoneMult, setSPivotZoneMult] = useState(() => {
    const saved = typeof window !== "undefined" ? parseFloat(localStorage.getItem("strategy_pivot_zone_mult") ?? "") : NaN;
    return Number.isFinite(saved) ? saved : 0.3;
  });
  const [lsEnabled, setLsEnabled] = useState(() => typeof window !== "undefined" && localStorage.getItem("nifty_liq_swing_enabled") === "true");
  const [lsLen, setLsLen] = useState(() => {
    const saved = typeof window !== "undefined" ? parseInt(localStorage.getItem("nifty_liq_swing_len") ?? "", 10) : NaN;
    return Number.isFinite(saved) && saved > 0 ? saved : 14;
  });
  const [sLsEnabled, setSLsEnabled] = useState(() => typeof window !== "undefined" && localStorage.getItem("strategy_liq_swing_enabled") === "true");
  const [sLsLen, setSLsLen] = useState(() => {
    const saved = typeof window !== "undefined" ? parseInt(localStorage.getItem("strategy_liq_swing_len") ?? "", 10) : NaN;
    return Number.isFinite(saved) && saved > 0 ? saved : 14;
  });

  const [atrEnabled, setAtrEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_atr_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [atrPeriod, setAtrPeriod] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("nifty_atr_period");
      return saved !== null ? parseInt(saved, 10) : 14;
    }
    return 14;
  });
  const [atrColor, setAtrColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("nifty_atr_color")) || "#ff9800");

  const [sAtrEnabled, setSAtrEnabled] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_atr_enabled");
      return saved !== null ? saved === "true" : false;
    }
    return false;
  });
  const [sAtrPeriod, setSAtrPeriod] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("strategy_atr_period");
      return saved !== null ? parseInt(saved, 10) : 14;
    }
    return 14;
  });
  const [sAtrColor, setSAtrColor] = useState(() => (typeof window !== "undefined" && localStorage.getItem("strategy_atr_color")) || "#ff9800");



  // Save indicator settings
  useEffect(() => {
    localStorage.setItem("nifty_ema1_enabled", String(ema1Enabled));
    localStorage.setItem("nifty_ema1_period", String(ema1Period));
    localStorage.setItem("nifty_ema1_color", ema1Color);
    localStorage.setItem("nifty_ema2_enabled", String(ema2Enabled));
    localStorage.setItem("nifty_ema2_period", String(ema2Period));
    localStorage.setItem("nifty_ema2_color", ema2Color);

    localStorage.setItem("nifty_utbot1_enabled", String(utbot1Enabled));
    localStorage.setItem("nifty_utbot1_key", String(utbot1Key));
    localStorage.setItem("nifty_utbot1_atr", String(utbot1Atr));
    localStorage.setItem("nifty_utbot1_buy_color", utbot1BuyColor);
    localStorage.setItem("nifty_utbot1_sell_color", utbot1SellColor);

    localStorage.setItem("nifty_utbot2_enabled", String(utbot2Enabled));
    localStorage.setItem("nifty_utbot2_key", String(utbot2Key));
    localStorage.setItem("nifty_utbot2_atr", String(utbot2Atr));
    localStorage.setItem("nifty_utbot2_buy_color", utbot2BuyColor);
    localStorage.setItem("nifty_utbot2_sell_color", utbot2SellColor);

    localStorage.setItem("nifty_utbot3_enabled", String(utbot3Enabled));
    localStorage.setItem("nifty_utbot3_key", String(utbot3Key));
    localStorage.setItem("nifty_utbot3_atr", String(utbot3Atr));
    localStorage.setItem("nifty_utbot3_buy_color", utbot3BuyColor);
    localStorage.setItem("nifty_utbot3_sell_color", utbot3SellColor);

    localStorage.setItem("nifty_utbot4_enabled", String(utbot4Enabled));
    localStorage.setItem("nifty_utbot4_key", String(utbot4Key));
    localStorage.setItem("nifty_utbot4_atr", String(utbot4Atr));
    localStorage.setItem("nifty_utbot4_buy_color", utbot4BuyColor);
    localStorage.setItem("nifty_utbot4_sell_color", utbot4SellColor);

    localStorage.setItem("nifty_utbot5_enabled", String(utbot5Enabled));
    localStorage.setItem("nifty_utbot5_key", String(utbot5Key));
    localStorage.setItem("nifty_utbot5_atr", String(utbot5Atr));
    localStorage.setItem("nifty_utbot5_buy_color", utbot5BuyColor);
    localStorage.setItem("nifty_utbot5_sell_color", utbot5SellColor);

    localStorage.setItem("strategy_heiken_ashi", String(heikenAshi));
    localStorage.setItem("nifty_heiken_ashi", String(niftyHeikenAshi));
    localStorage.setItem("nifty_timeframe", String(niftyTf));

    localStorage.setItem("strategy_ema1_enabled", String(sEma1Enabled));
    localStorage.setItem("strategy_ema1_period", String(sEma1Period));
    localStorage.setItem("strategy_ema1_color", sEma1Color);
    localStorage.setItem("strategy_ema2_enabled", String(sEma2Enabled));
    localStorage.setItem("strategy_ema2_period", String(sEma2Period));
    localStorage.setItem("strategy_ema2_color", sEma2Color);

    localStorage.setItem("strategy_utbot1_enabled", String(sUtbot1Enabled));
    localStorage.setItem("strategy_utbot1_key", String(sUtbot1Key));
    localStorage.setItem("strategy_utbot1_atr", String(sUtbot1Atr));
    localStorage.setItem("strategy_utbot1_buy_color", sUtbot1BuyColor);
    localStorage.setItem("strategy_utbot1_sell_color", sUtbot1SellColor);

    localStorage.setItem("strategy_utbot2_enabled", String(sUtbot2Enabled));
    localStorage.setItem("strategy_utbot2_key", String(sUtbot2Key));
    localStorage.setItem("strategy_utbot2_atr", String(sUtbot2Atr));
    localStorage.setItem("strategy_utbot2_buy_color", sUtbot2BuyColor);
    localStorage.setItem("strategy_utbot2_sell_color", sUtbot2SellColor);

    localStorage.setItem("strategy_utbot3_enabled", String(sUtbot3Enabled));
    localStorage.setItem("strategy_utbot3_key", String(sUtbot3Key));
    localStorage.setItem("strategy_utbot3_atr", String(sUtbot3Atr));
    localStorage.setItem("strategy_utbot3_buy_color", sUtbot3BuyColor);
    localStorage.setItem("strategy_utbot3_sell_color", sUtbot3SellColor);

    localStorage.setItem("strategy_utbot4_enabled", String(sUtbot4Enabled));
    localStorage.setItem("strategy_utbot4_key", String(sUtbot4Key));
    localStorage.setItem("strategy_utbot4_atr", String(sUtbot4Atr));
    localStorage.setItem("strategy_utbot4_buy_color", sUtbot4BuyColor);
    localStorage.setItem("strategy_utbot4_sell_color", sUtbot4SellColor);

    localStorage.setItem("strategy_utbot5_enabled", String(sUtbot5Enabled));
    localStorage.setItem("strategy_utbot5_key", String(sUtbot5Key));
    localStorage.setItem("strategy_utbot5_atr", String(sUtbot5Atr));
    localStorage.setItem("strategy_utbot5_buy_color", sUtbot5BuyColor);
    localStorage.setItem("strategy_utbot5_sell_color", sUtbot5SellColor);

    localStorage.setItem("nifty_st1_enabled", String(st1Enabled));
    localStorage.setItem("nifty_st1_period", String(st1Period));
    localStorage.setItem("nifty_st1_mult", String(st1Mult));
    localStorage.setItem("nifty_st1_up_color", st1UpColor);
    localStorage.setItem("nifty_st1_down_color", st1DownColor);
    localStorage.setItem("nifty_st2_enabled", String(st2Enabled));
    localStorage.setItem("nifty_st2_period", String(st2Period));
    localStorage.setItem("nifty_st2_mult", String(st2Mult));
    localStorage.setItem("nifty_st2_up_color", st2UpColor);
    localStorage.setItem("nifty_st2_down_color", st2DownColor);

    localStorage.setItem("nifty_pivot_enabled", String(pivotEnabled));
    localStorage.setItem("nifty_pivot_p_color", pivotPColor);
    localStorage.setItem("nifty_pivot_r_color", pivotRColor);
    localStorage.setItem("nifty_pivot_s_color", pivotSColor);
    localStorage.setItem("nifty_pivot_zone_enabled", String(pivotZoneEnabled));
    localStorage.setItem("nifty_pivot_zone_mult", String(pivotZoneMult));
    localStorage.setItem("nifty_liq_swing_enabled", String(lsEnabled));
    localStorage.setItem("nifty_liq_swing_len", String(lsLen));
    localStorage.setItem("nifty_atr_enabled", String(atrEnabled));
    localStorage.setItem("nifty_atr_period", String(atrPeriod));
    localStorage.setItem("nifty_atr_color", atrColor);

    localStorage.setItem("strategy_st1_enabled", String(sSt1Enabled));
    localStorage.setItem("strategy_st1_period", String(sSt1Period));
    localStorage.setItem("strategy_st1_mult", String(sSt1Mult));
    localStorage.setItem("strategy_st1_up_color", sSt1UpColor);
    localStorage.setItem("strategy_st1_down_color", sSt1DownColor);
    localStorage.setItem("strategy_st2_enabled", String(sSt2Enabled));
    localStorage.setItem("strategy_st2_period", String(sSt2Period));
    localStorage.setItem("strategy_st2_mult", String(sSt2Mult));
    localStorage.setItem("strategy_st2_up_color", sSt2UpColor);
    localStorage.setItem("strategy_st2_down_color", sSt2DownColor);

    localStorage.setItem("strategy_pivot_enabled", String(sPivotEnabled));
    localStorage.setItem("strategy_pivot_p_color", sPivotPColor);
    localStorage.setItem("strategy_pivot_r_color", sPivotRColor);
    localStorage.setItem("strategy_pivot_s_color", sPivotSColor);
    localStorage.setItem("strategy_pivot_zone_enabled", String(sPivotZoneEnabled));
    localStorage.setItem("strategy_pivot_zone_mult", String(sPivotZoneMult));
    localStorage.setItem("strategy_liq_swing_enabled", String(sLsEnabled));
    localStorage.setItem("strategy_liq_swing_len", String(sLsLen));
    localStorage.setItem("strategy_atr_enabled", String(sAtrEnabled));
    localStorage.setItem("strategy_atr_period", String(sAtrPeriod));
    localStorage.setItem("strategy_atr_color", sAtrColor);

    localStorage.setItem("nifty_se_enabled", String(seEnabled));
    localStorage.setItem("nifty_se1_period", String(se1Period));
    localStorage.setItem("nifty_se2_period", String(se2Period));
    localStorage.setItem("nifty_se_time", seTime);
    localStorage.setItem("nifty_se_count", String(seCount));
    localStorage.setItem("nifty_se_matype", seMaType);
    localStorage.setItem("nifty_se1_color", se1Color);
    localStorage.setItem("nifty_se2_color", se2Color);

    localStorage.setItem("nifty_macd_enabled", String(macdEnabled));
    localStorage.setItem("nifty_macd_fast", String(macdFast));
    localStorage.setItem("nifty_macd_slow", String(macdSlow));
    localStorage.setItem("nifty_macd_signal", String(macdSignal));
    localStorage.setItem("nifty_macd_line_color", macdLineColor);
    localStorage.setItem("nifty_macd_signal_color", macdSignalColor);
    localStorage.setItem("nifty_macd_hist_up_color", macdHistUpColor);
    localStorage.setItem("nifty_macd_hist_down_color", macdHistDownColor);

    localStorage.setItem("nifty_su1_enabled", String(su1Enabled));
    localStorage.setItem("nifty_su1_key", String(su1Key));
    localStorage.setItem("nifty_su1_atr", String(su1Atr));
    localStorage.setItem("nifty_su1_buy_color", su1BuyColor);
    localStorage.setItem("nifty_su1_sell_color", su1SellColor);
    localStorage.setItem("nifty_su2_enabled", String(su2Enabled));
    localStorage.setItem("nifty_su2_key", String(su2Key));
    localStorage.setItem("nifty_su2_atr", String(su2Atr));
    localStorage.setItem("nifty_su2_buy_color", su2BuyColor);
    localStorage.setItem("nifty_su2_sell_color", su2SellColor);
    localStorage.setItem("nifty_su_time", suTime);
    localStorage.setItem("nifty_su_count", String(suCount));

    localStorage.setItem("nifty_srma_enabled", String(srmaEnabled));
    localStorage.setItem("nifty_srma_length", String(srmaLength));
    localStorage.setItem("nifty_srma_trig", String(srmaTrig));
    localStorage.setItem("nifty_srma_atr", String(srmaAtr));
    localStorage.setItem("nifty_srma_mult", String(srmaMult));
    localStorage.setItem("nifty_srma_range", srmaRange);
    localStorage.setItem("nifty_srma_colorstyle", srmaColorStyle);
    localStorage.setItem("nifty_srma_bull_color", srmaBullColor);
    localStorage.setItem("nifty_srma_bear_color", srmaBearColor);
    localStorage.setItem("nifty_srma_neutral_color", srmaNeutralColor);

    localStorage.setItem("strategy_se_enabled", String(sSeEnabled));
    localStorage.setItem("strategy_se1_period", String(sSe1Period));
    localStorage.setItem("strategy_se2_period", String(sSe2Period));
    localStorage.setItem("strategy_se_time", sSeTime);
    localStorage.setItem("strategy_se_count", String(sSeCount));
    localStorage.setItem("strategy_se_matype", sSeMaType);
    localStorage.setItem("strategy_se1_color", sSe1Color);
    localStorage.setItem("strategy_se2_color", sSe2Color);

    localStorage.setItem("strategy_macd_enabled", String(sMacdEnabled));
    localStorage.setItem("strategy_macd_fast", String(sMacdFast));
    localStorage.setItem("strategy_macd_slow", String(sMacdSlow));
    localStorage.setItem("strategy_macd_signal", String(sMacdSignal));
    localStorage.setItem("strategy_macd_line_color", sMacdLineColor);
    localStorage.setItem("strategy_macd_signal_color", sMacdSignalColor);
    localStorage.setItem("strategy_macd_hist_up_color", sMacdHistUpColor);
    localStorage.setItem("strategy_macd_hist_down_color", sMacdHistDownColor);

    localStorage.setItem("strategy_su1_enabled", String(sSu1Enabled));
    localStorage.setItem("strategy_su1_key", String(sSu1Key));
    localStorage.setItem("strategy_su1_atr", String(sSu1Atr));
    localStorage.setItem("strategy_su1_buy_color", sSu1BuyColor);
    localStorage.setItem("strategy_su1_sell_color", sSu1SellColor);
    localStorage.setItem("strategy_su2_enabled", String(sSu2Enabled));
    localStorage.setItem("strategy_su2_key", String(sSu2Key));
    localStorage.setItem("strategy_su2_atr", String(sSu2Atr));
    localStorage.setItem("strategy_su2_buy_color", sSu2BuyColor);
    localStorage.setItem("strategy_su2_sell_color", sSu2SellColor);
    localStorage.setItem("strategy_su_time", sSuTime);
    localStorage.setItem("strategy_su_count", String(sSuCount));

    localStorage.setItem("strategy_srma_enabled", String(sSrmaEnabled));
    localStorage.setItem("strategy_srma_length", String(sSrmaLength));
    localStorage.setItem("strategy_srma_trig", String(sSrmaTrig));
    localStorage.setItem("strategy_srma_atr", String(sSrmaAtr));
    localStorage.setItem("strategy_srma_mult", String(sSrmaMult));
    localStorage.setItem("strategy_srma_range", sSrmaRange);
    localStorage.setItem("strategy_srma_colorstyle", sSrmaColorStyle);
    localStorage.setItem("strategy_srma_bull_color", sSrmaBullColor);
    localStorage.setItem("strategy_srma_bear_color", sSrmaBearColor);
    localStorage.setItem("strategy_srma_neutral_color", sSrmaNeutralColor);
  }, [
    ema1Enabled, ema1Period, ema1Color, ema2Enabled, ema2Period, ema2Color,
    utbot1Enabled, utbot1Key, utbot1Atr, utbot1BuyColor, utbot1SellColor,
    utbot2Enabled, utbot2Key, utbot2Atr, utbot2BuyColor, utbot2SellColor,
    utbot3Enabled, utbot3Key, utbot3Atr, utbot3BuyColor, utbot3SellColor,
    utbot4Enabled, utbot4Key, utbot4Atr, utbot4BuyColor, utbot4SellColor,
    utbot5Enabled, utbot5Key, utbot5Atr, utbot5BuyColor, utbot5SellColor,
    st1Enabled, st1Period, st1Mult, st1UpColor, st1DownColor,
    st2Enabled, st2Period, st2Mult, st2UpColor, st2DownColor,
    heikenAshi, niftyHeikenAshi, niftyTf,
    sEma1Enabled, sEma1Period, sEma1Color, sEma2Enabled, sEma2Period, sEma2Color,
    sUtbot1Enabled, sUtbot1Key, sUtbot1Atr, sUtbot1BuyColor, sUtbot1SellColor,
    sUtbot2Enabled, sUtbot2Key, sUtbot2Atr, sUtbot2BuyColor, sUtbot2SellColor,
    sUtbot3Enabled, sUtbot3Key, sUtbot3Atr, sUtbot3BuyColor, sUtbot3SellColor,
    sUtbot4Enabled, sUtbot4Key, sUtbot4Atr, sUtbot4BuyColor, sUtbot4SellColor,
    sUtbot5Enabled, sUtbot5Key, sUtbot5Atr, sUtbot5BuyColor, sUtbot5SellColor,
    sSt1Enabled, sSt1Period, sSt1Mult, sSt1UpColor, sSt1DownColor,
    sSt2Enabled, sSt2Period, sSt2Mult, sSt2UpColor, sSt2DownColor,
    seEnabled, se1Period, se2Period, seTime, seCount, seMaType, se1Color, se2Color,
    sSeEnabled, sSe1Period, sSe2Period, sSeTime, sSeCount, sSeMaType, sSe1Color, sSe2Color,
    su1Enabled, su1Key, su1Atr, su1BuyColor, su1SellColor,
    su2Enabled, su2Key, su2Atr, su2BuyColor, su2SellColor,
    suTime, suCount,
    srmaEnabled, srmaLength, srmaTrig, srmaAtr, srmaMult, srmaRange, srmaColorStyle, srmaBullColor, srmaBearColor, srmaNeutralColor,
    macdEnabled, macdFast, macdSlow, macdSignal,
    macdLineColor, macdSignalColor, macdHistUpColor, macdHistDownColor,
    sMacdEnabled, sMacdFast, sMacdSlow, sMacdSignal,
    sMacdLineColor, sMacdSignalColor, sMacdHistUpColor, sMacdHistDownColor,
    pivotEnabled, pivotPColor, pivotRColor, pivotSColor,
    sPivotEnabled, sPivotPColor, sPivotRColor, sPivotSColor,
    lsEnabled, lsLen, sLsEnabled, sLsLen,
    atrEnabled, atrPeriod, atrColor,
    sAtrEnabled, sAtrPeriod, sAtrColor,
    pivotZoneEnabled, pivotZoneMult, sPivotZoneEnabled, sPivotZoneMult,
    sSu1Enabled, sSu1Key, sSu1Atr, sSu1BuyColor, sSu1SellColor,
    sSu2Enabled, sSu2Key, sSu2Atr, sSu2BuyColor, sSu2SellColor,
    sSuTime, sSuCount,
    sSrmaEnabled, sSrmaLength, sSrmaTrig, sSrmaAtr, sSrmaMult, sSrmaRange, sSrmaColorStyle, sSrmaBullColor, sSrmaBearColor, sSrmaNeutralColor
  ]);

  const activeSymbolsKey = useMemo(() => {
    const syms: string[] = [];
    activeTrades.forEach((t) => { if (!syms.includes(t.symbol)) syms.push(t.symbol); });
    waitingTrades.forEach((t) => { if (!syms.includes(t.symbol)) syms.push(t.symbol); });
    return syms.sort().join(",");
  }, [activeTrades, waitingTrades]);

  const activeSymbols = useMemo(() => {
    const set = new Set<string>();
    activeSymbolsKey.split(",").filter(Boolean).forEach((s) => set.add(s));
    return set;
  }, [activeSymbolsKey]);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    // Multi-day back-history (older than the live 700-candle window) — fetched once
    fetch(NIFTY50_HISTORY_URL)
      .then((r) => r.json())
      .then((data) => {
        if (disposed) return;
        setNiftyHistory((data.candles || []).filter((c: CandleData) => isValidCandle(c)));
      })
      .catch(() => {});

    // Load full session history first (Zerodha-style): REST snapshot, then WS patches
    fetch(NIFTY50_REST_URL)
      .then((r) => r.json())
      .then((data) => {
        if (disposed) return;
        const completed = (data.completedCandles || []).filter((c: CandleData) => isValidCandle(c));
        const current = data.currentCandle && isValidCandle(data.currentCandle) ? data.currentCandle : null;
        if (completed.length > 0 || current) {
          setNifty50Data({ completedCandles: completed, currentCandle: current });
        }
      })
      .catch(() => {});

    function connect() {
      if (disposed) return;
      ws = new WebSocket(NIFTY50_WS_URL);

      ws.onopen = () => {
        if (disposed) return;
        setNifty50Connected(true);
      };

      ws.onmessage = (event) => {
        if (disposed) return;
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "snapshot" || msg.type === "update") {
            const incomingCompleted = (msg.completedCandles || []).filter((c: CandleData) => isValidCandle(c));
            const incomingCurrent = msg.currentCandle && isValidCandle(msg.currentCandle) ? msg.currentCandle : null;

            setNifty50Data((prev) => {
              // Sticky guard: if incoming data is filtered out entirely but we have data, keep the old data
              if (incomingCompleted.length === 0 && !incomingCurrent && prev.completedCandles.length > 0) {
                return prev;
              }
              // Merge by candle time — WS updates only patch/append, never clobber history
              const map = new Map<number, CandleData>();
              for (const c of prev.completedCandles) map.set(toChartTime(c.time) as number, c);
              for (const c of incomingCompleted) map.set(toChartTime(c.time) as number, c);
              const merged = Array.from(map.values())
                .sort((a, b) => (toChartTime(a.time) as number) - (toChartTime(b.time) as number));
              return {
                completedCandles: merged.slice(-700),
                currentCandle: incomingCurrent,
              };
            });
          }
        } catch {}
      };

      ws.onclose = () => {
        if (disposed) return;
        setNifty50Connected(false);
        reconnectTimeout = setTimeout(connect, 3000);
      };

      ws.onerror = () => {
        ws?.close();
      };
    }

    connect();

    return () => {
      disposed = true;
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      ws?.close();
      setNifty50Data({ completedCandles: [], currentCandle: null });
      setNifty50Connected(false);
    };
  }, []);

  useEffect(() => {
    const container = nifty50ChartRef.current;
    if (!container) return;

    const allCandles = [...niftyHistory, ...(nifty50Data.completedCandles || [])].filter((c) => c != null);
    if (nifty50Data.currentCandle) {
      allCandles.push(nifty50Data.currentCandle);
    }

    if (allCandles.length === 0) return;

    if (!nifty50ChartInstance.current) {
      const chart = createChart(container, {
        width: container.clientWidth,
        height: container.clientHeight,
        layout: {
          background: { color: "transparent" },
          textColor: "#333",
          fontSize: 10,
        },
        grid: {
          vertLines: { color: "rgba(0,0,0,0.04)" },
          horzLines: { color: "rgba(0,0,0,0.04)" },
        },
        timeScale: {
          timeVisible: true,
          secondsVisible: false,
          borderColor: "rgba(0,0,0,0.1)",
          barSpacing: Math.max(container.clientWidth / 120, 5),
        },
        rightPriceScale: {
          borderColor: "rgba(0,0,0,0.1)",
        },
        handleScroll: { mouseWheel: false },
        handleScale: { mouseWheel: false },
      });

      attachCtrlWheelZoom(chart, container);

      const series = chart.addSeries(CandlestickSeries, {
        upColor: "#0a8a43",
        downColor: "#d12b2b",
        borderUpColor: "#0a8a43",
        borderDownColor: "#d12b2b",
        wickUpColor: "#0a8a43",
        wickDownColor: "#d12b2b",
      });

      series.priceScale().applyOptions({ scaleMargins: { top: 0.05, bottom: 0.08 } });

      attachCandleTooltip(chart, series, container);

      const ema1Line = chart.addSeries(LineSeries, { color: ema1Color, lineWidth: 1 });
      const ema2Line = chart.addSeries(LineSeries, { color: ema2Color, lineWidth: 1 });
      const se1Line = chart.addSeries(LineSeries, { color: "#1d4ed8", lineWidth: 2 });
      const se2Line = chart.addSeries(LineSeries, { color: "#db2777", lineWidth: 2 });

      const labelPlugin = new UTBotLabelsPrimitive();
      series.attachPrimitive(labelPlugin);

      const st1Plugin = new SuperTrendPrimitive();
      const st2Plugin = new SuperTrendPrimitive();
      series.attachPrimitive(st1Plugin);
      series.attachPrimitive(st2Plugin);

      const srmaPlugin = new SentimentRangeMaPrimitive();
      series.attachPrimitive(srmaPlugin);

      const pivotPlugin = new PivotPointsPrimitive();
      series.attachPrimitive(pivotPlugin);
      const lsPlugin = new LiquiditySwingsPrimitive();
      series.attachPrimitive(lsPlugin);

      nifty50ChartInstance.current = chart;
      nifty50SeriesInstance.current = { main: series, ema1: ema1Line, ema2: ema2Line, se1: se1Line, se2: se2Line, labelPlugin, st1Plugin, st2Plugin, srmaPlugin, pivotPlugin, lsPlugin, macd: null, atr: null };

      const ro = new ResizeObserver(() => {
        if (!nifty50ChartInstance.current) return;
        chart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
        chart.timeScale().applyOptions({ barSpacing: Math.max(container.clientWidth / 120, 5) });
      });
      ro.observe(container);
      nifty50Observer.current = ro;
    }

    if (!nifty50SeriesInstance.current) return;
    const { main, ema1: ema1Line, ema2: ema2Line, se1: se1Line, se2: se2Line, labelPlugin, st1Plugin, st2Plugin, srmaPlugin, pivotPlugin, lsPlugin } = nifty50SeriesInstance.current;

    const mapped = allCandles
      .filter((c) => isValidCandle(c))
      .map((c) => ({
        time: toChartTime(c.time),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }))
      .filter((c) => c.time > 0);

    const deduped = new Map<number, typeof mapped[0]>();
    for (const c of mapped) deduped.set(c.time as number, c);
    const validCandles = Array.from(deduped.values())
      .sort((a, b) => (a.time as number) - (b.time as number));
    const tfCandles = resampleCandles(validCandles, niftyTf);

    if (tfCandles.length > 0) {
      const displayCandles = niftyHeikenAshi ? toHeikenAshi(tfCandles) : tfCandles;
      main.setData(displayCandles);

      const closePrices = displayCandles.map(c => c.close);

      if (ema1Enabled) {
        const ema1Values = calculateEMA(closePrices, ema1Period);
        if (ema1Values.length > 0) {
          ema1Line.setData(ema1Values.map((val, idx) => ({
            time: displayCandles[idx + (closePrices.length - ema1Values.length)].time,
            value: val,
          })));
        } else {
          ema1Line.setData([]);
        }
      } else {
        ema1Line.setData([]);
      }

      if (ema2Enabled) {
        const ema2Values = calculateEMA(closePrices, ema2Period);
        if (ema2Values.length > 0) {
          ema2Line.setData(ema2Values.map((val, idx) => ({
            time: displayCandles[idx + (closePrices.length - ema2Values.length)].time,
            value: val,
          })));
        } else {
          ema2Line.setData([]);
        }
      } else {
        ema2Line.setData([]);
      }

      ema1Line?.applyOptions({ color: ema1Color });
      ema2Line?.applyOptions({ color: ema2Color });

      const utbotCandles = displayCandles;
      const utbotLabels: UTBotLabel[] = [];

      if (utbot1Enabled) {
        calculateUTBot(utbotCandles, utbot1Key, utbot1Atr).forEach(s =>
          utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? utbot1BuyColor : utbot1SellColor })
        );
      }
      if (utbot2Enabled) {
        calculateUTBot(utbotCandles, utbot2Key, utbot2Atr).forEach(s =>
          utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? utbot2BuyColor : utbot2SellColor })
        );
      }
      if (utbot3Enabled) {
        calculateUTBot(utbotCandles, utbot3Key, utbot3Atr).forEach(s =>
          utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? utbot3BuyColor : utbot3SellColor })
        );
      }
      if (utbot4Enabled) {
        calculateUTBot(utbotCandles, utbot4Key, utbot4Atr).forEach(s =>
          utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? utbot4BuyColor : utbot4SellColor })
        );
      }
      if (utbot5Enabled) {
        calculateUTBot(utbotCandles, utbot5Key, utbot5Atr).forEach(s =>
          utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? utbot5BuyColor : utbot5SellColor })
        );
      }
      if (su1Enabled) {
        shortUtbotSignals(utbotCandles, su1Key, su1Atr, suTime, suCount).forEach(s =>
          utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? su1BuyColor : su1SellColor })
        );
      }
      if (su2Enabled) {
        shortUtbotSignals(utbotCandles, su2Key, su2Atr, suTime, suCount).forEach(s =>
          utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? su2BuyColor : su2SellColor })
        );
      }

      labelPlugin.setData(
        displayCandles.map((c) => ({ time: c.time as number, high: c.high, low: c.low })),
        utbotLabels
      );

      st1Plugin.setColors(st1UpColor, st1DownColor);
      st2Plugin.setColors(st2UpColor, st2DownColor);
      st1Plugin.setData(st1Enabled ? calculateSuperTrend(displayCandles, st1Period, st1Mult) : []);
      st2Plugin.setData(st2Enabled ? calculateSuperTrend(displayCandles, st2Period, st2Mult) : []);

      srmaPlugin.setColors(srmaBullColor, srmaBearColor, srmaNeutralColor);
      srmaPlugin.setData(srmaEnabled ? calculateSentimentRangeMA(displayCandles, {
        length: srmaLength,
        triggerSmoothing: srmaTrig,
        atrLength: srmaAtr,
        multiplier: srmaMult,
        rangeStyle: srmaRange,
        colorStyle: srmaColorStyle,
      }) : []);

      pivotPlugin.setColors(pivotPColor, pivotRColor, pivotSColor);
      const marketTfCandles = filterMarketHoursCandles(tfCandles);
      pivotPlugin.setData(pivotEnabled ? calculateDailyPivots(marketTfCandles, niftyPivotDays.current) : []);
      lsPlugin.setData(lsEnabled ? computeLiquiditySwings(marketTfCandles, lsLen) : []);
      pivotPlugin.setZones(pivotEnabled && pivotZoneEnabled ? calculateATR(marketTfCandles, 14) : [], pivotZoneMult);

      se1Line?.setData(seEnabled ? shortMaSeries(displayCandles, se1Period, seTime, seCount, seMaType) : []);
      se2Line?.setData(seEnabled ? shortMaSeries(displayCandles, se2Period, seTime, seCount, seMaType) : []);
      se1Line?.applyOptions({ color: se1Color });
      se2Line?.applyOptions({ color: se2Color });

      const inst = nifty50SeriesInstance.current;
      const chart = nifty50ChartInstance.current;
      if (chart && inst) {
        if (macdEnabled) {
          if (!inst.macd) {
            const pane = chart.addPane();
            const paneIdx = pane.paneIndex();
            inst.macd = {
              pane,
              hist: chart.addSeries(HistogramSeries, { color: "#26a69a", priceLineVisible: false, lastValueVisible: false }, paneIdx),
              macd: chart.addSeries(LineSeries, { color: "#2962ff", lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, paneIdx),
              signal: chart.addSeries(LineSeries, { color: "#ff6d00", lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, paneIdx),
            };
          }
          const m = calculateMACD(displayCandles, macdFast, macdSlow, macdSignal);
          inst.macd.macd.applyOptions({ color: macdLineColor });
          inst.macd.signal.applyOptions({ color: macdSignalColor });
          const histUp = hexToRgba(macdHistUpColor, 0.5);
          const histDown = hexToRgba(macdHistDownColor, 0.5);
          inst.macd.hist.setData(m.hist.map((h) => ({ ...h, color: h.value >= 0 ? histUp : histDown })));
          inst.macd.macd.setData(m.macd);
          inst.macd.signal.setData(m.signal);
        } else if (inst.macd) {
          chart.removePane(inst.macd.pane.paneIndex());
          inst.macd = null;
        }
        if (atrEnabled) {
          if (!inst.atr) {
            const pane = chart.addPane();
            inst.atr = {
              pane,
              atr: chart.addSeries(LineSeries, { color: atrColor, lineWidth: 1, priceLineVisible: false, lastValueVisible: true }, pane.paneIndex()),
            };
          }
          inst.atr.atr.applyOptions({ color: atrColor });
          // Real candles, not Heiken Ashi — the pane is the veto's ruler.
          inst.atr.atr.setData(calculateATR(tfCandles, atrPeriod));
        } else if (inst.atr) {
          chart.removePane(inst.atr.pane.paneIndex());
          inst.atr = null;
        }
      }
    }
  }, [nifty50Data, niftyHistory, ema1Enabled, ema1Period, ema1Color, ema2Enabled, ema2Period, ema2Color,
      utbot1Enabled, utbot1Key, utbot1Atr, utbot1BuyColor, utbot1SellColor,
      utbot2Enabled, utbot2Key, utbot2Atr, utbot2BuyColor, utbot2SellColor,
      utbot3Enabled, utbot3Key, utbot3Atr, utbot3BuyColor, utbot3SellColor,
      utbot4Enabled, utbot4Key, utbot4Atr, utbot4BuyColor, utbot4SellColor,
      utbot5Enabled, utbot5Key, utbot5Atr, utbot5BuyColor, utbot5SellColor,
      st1Enabled, st1Period, st1Mult, st1UpColor, st1DownColor,
      st2Enabled, st2Period, st2Mult, st2UpColor, st2DownColor,
      seEnabled, se1Period, se2Period, seTime, seCount, seMaType, se1Color, se2Color,
      su1Enabled, su1Key, su1Atr, su1BuyColor, su1SellColor,
      su2Enabled, su2Key, su2Atr, su2BuyColor, su2SellColor,
      suTime, suCount,
      srmaEnabled, srmaLength, srmaTrig, srmaAtr, srmaMult, srmaRange, srmaColorStyle, srmaBullColor, srmaBearColor, srmaNeutralColor,
      macdEnabled, macdFast, macdSlow, macdSignal,
      macdLineColor, macdSignalColor, macdHistUpColor, macdHistDownColor, niftyHeikenAshi, niftyTf,
      pivotEnabled, pivotPColor, pivotRColor, pivotSColor,
      lsEnabled, lsLen,
      atrEnabled, atrPeriod, atrColor,
      pivotZoneEnabled, pivotZoneMult]);

  useEffect(() => {
    return () => {
      if (nifty50Observer.current) {
        nifty50Observer.current.disconnect();
        nifty50Observer.current = null;
      }
      Object.values(observers.current).forEach((obs) => obs.disconnect());
      observers.current = {};

      if (nifty50ChartInstance.current) {
        nifty50ChartInstance.current.remove();
        nifty50ChartInstance.current = null;
        nifty50SeriesInstance.current = null;
      }
      Object.values(chartInstances.current).forEach((chart) => chart.remove());
      chartInstances.current = {};
      seriesInstances.current = {};
    };
  }, []);

  useEffect(() => {
    const fetchCandles = () => {
      setSpinning(true);
      fetchSymbolCandles()
        .then((result) => {
          const filteredResult: SymbolCandles = {};
          for (const sym of Object.keys(result)) {
            filteredResult[sym] = (result[sym] || []).filter(c => isValidCandle(c));
          }
          // Bound symbols chart the candles the strategy actually evaluates
          for (const [sym, src] of Object.entries(niftySignalBindings)) {
            if (filteredResult[src]?.length) filteredResult[sym] = filteredResult[src];
          }
          setSymbolCandles(filteredResult);
          setError(null);
        })
        .catch(() => {
          setError("Failed to fetch from strategy server");
        })
        .finally(() => {
          setLoading(false);
          setSpinning(false);
        });
    };

    const kickoff = setTimeout(fetchCandles, 0);
    const interval = setInterval(fetchCandles, 60000);

    return () => {
      clearTimeout(kickoff);
      clearInterval(interval);
    };
  }, [refreshKey, niftySignalBindings]);

  useEffect(() => {
    const symbols = Object.keys(symbolCandles)
      .filter((s) => activeSymbols.has(s))
      .slice(0, 8);

    Object.keys(chartInstances.current).forEach((key) => {
      if (!symbols.includes(key)) {
        chartInstances.current[key]?.remove();
        delete chartInstances.current[key];
        delete seriesInstances.current[key];
        delete symbolPivotDays.current[key];
      }
    });

    symbols.forEach((symbol) => {
      const container = chartRefs.current[symbol];
      if (!container) return;

      const candles = symbolCandles[symbol];
      if (!candles || candles.length === 0) return;

      if (!chartInstances.current[symbol]) {
        const chart = createChart(container, {
          width: container.clientWidth,
          height: container.clientHeight,
          layout: {
            background: { color: "rgba(0,0,0,0.9)" },
            textColor: "#eee",
            fontSize: 10,
          },
          grid: {
            vertLines: { color: "rgba(255,255,255,0.14)" },
            horzLines: { color: "rgba(255,255,255,0.14)" },
          },
          timeScale: {
            timeVisible: true,
            secondsVisible: false,
            borderColor: "rgba(255,255,255.1)",
            barSpacing: Math.max(container.clientWidth / 120, 5),
          },
          rightPriceScale: {
            borderColor: "rgba(255,255,255.1)",
          },
          handleScroll: { mouseWheel: false },
          handleScale: { mouseWheel: false },
        });

        attachCtrlWheelZoom(chart, container);

        const main = chart.addSeries(CandlestickSeries,
          niftySignalBindings[symbol] ? FAKE_CANDLE_COLORS : REAL_CANDLE_COLORS);

        main.priceScale().applyOptions({ scaleMargins: { top: 0.05, bottom: 0.08 } });

        attachCandleTooltip(chart, main, container);

        const ema1Line = chart.addSeries(LineSeries, { color: sEma1Color, lineWidth: 1 });
        const ema2Line = chart.addSeries(LineSeries, { color: sEma2Color, lineWidth: 1 });
        const se1Line = chart.addSeries(LineSeries, { color: "#1d4ed8", lineWidth: 2 });
        const se2Line = chart.addSeries(LineSeries, { color: "#db2777", lineWidth: 2 });

        const labelPlugin = new UTBotLabelsPrimitive();
        main.attachPrimitive(labelPlugin);

        const st1Plugin = new SuperTrendPrimitive();
        const st2Plugin = new SuperTrendPrimitive();
        main.attachPrimitive(st1Plugin);
        main.attachPrimitive(st2Plugin);

        const srmaPlugin = new SentimentRangeMaPrimitive();
        main.attachPrimitive(srmaPlugin);

        const pivotPlugin = new PivotPointsPrimitive();
        main.attachPrimitive(pivotPlugin);
        const lsPlugin = new LiquiditySwingsPrimitive();
        main.attachPrimitive(lsPlugin);

        chartInstances.current[symbol] = chart;
        seriesInstances.current[symbol] = { main, ema1: ema1Line, ema2: ema2Line, se1: se1Line, se2: se2Line, markerPlugin: createSeriesMarkers(main), labelPlugin, st1Plugin, st2Plugin, srmaPlugin, pivotPlugin, lsPlugin, macd: null, atr: null };

        const ro = new ResizeObserver(() => {
          if (!chartInstances.current[symbol]) return;
          chart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
          chart.timeScale().applyOptions({ barSpacing: Math.max(container.clientWidth / 120, 5) });
        });
        ro.observe(container);
        observers.current[symbol] = ro;
      }

      if (!seriesInstances.current[symbol]) return;
      const { main, ema1: ema1Line, ema2: ema2Line, se1: se1Line, se2: se2Line, markerPlugin, labelPlugin, st1Plugin, st2Plugin, srmaPlugin, pivotPlugin, lsPlugin } = seriesInstances.current[symbol];
      main.applyOptions(niftySignalBindings[symbol] ? FAKE_CANDLE_COLORS : REAL_CANDLE_COLORS);

      const mapped = candles
        .filter((c) => isValidCandle(c))
        .map((c) => ({
          time: toChartTime(c.time),
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }))
        .filter((c) => c.time > 0);

      const deduped = new Map<number, typeof mapped[0]>();
      for (const c of mapped) deduped.set(c.time as number, c);
      const validCandles = Array.from(deduped.values())
        .sort((a, b) => (a.time as number) - (b.time as number));

      if (validCandles.length > 0) {
        const displayCandles = heikenAshi ? toHeikenAshi(validCandles) : validCandles;
        main.setData(displayCandles);

        const closePrices = displayCandles.map(c => c.close);
        const ema1Values = sEma1Enabled ? calculateEMA(closePrices, sEma1Period) : [];
        const ema2Values = sEma2Enabled ? calculateEMA(closePrices, sEma2Period) : [];

        ema1Line.setData(ema1Values.map((val, idx) => ({
          time: displayCandles[idx + (closePrices.length - ema1Values.length)].time,
          value: val,
        })));
        ema2Line.setData(ema2Values.map((val, idx) => ({
          time: displayCandles[idx + (closePrices.length - ema2Values.length)].time,
          value: val,
        })));

        ema1Line?.applyOptions({ color: sEma1Color });
        ema2Line?.applyOptions({ color: sEma2Color });

        const markers: SeriesMarker<Time>[] = candles
          .filter((c) => c.signal === "BUY" || c.signal === "SELL" || c.signal === "BOOMBUY")
          .map((c) => ({
            time: toChartTime(c.time) as Time,
            position: (c.signal === "BUY" || c.signal === "BOOMBUY") ? "belowBar" as const : "aboveBar" as const,
            color: c.signal === "BOOMBUY" ? "goldenrod" : (c.signal === "BUY" ? "#90ee90" : "#d12b2b"),
            shape: (c.signal === "BUY" || c.signal === "BOOMBUY") ? "arrowUp" as const : "arrowDown" as const,
            text: "",
          }));

        markerPlugin.setMarkers(markers);

        const utbotLabels: UTBotLabel[] = [];

        if (sUtbot1Enabled) {
          calculateUTBot(displayCandles, sUtbot1Key, sUtbot1Atr).forEach(s =>
            utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? sUtbot1BuyColor : sUtbot1SellColor })
          );
        }
        if (sUtbot2Enabled) {
          calculateUTBot(displayCandles, sUtbot2Key, sUtbot2Atr).forEach(s =>
            utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? sUtbot2BuyColor : sUtbot2SellColor })
          );
        }
        if (sUtbot3Enabled) {
          calculateUTBot(displayCandles, sUtbot3Key, sUtbot3Atr).forEach(s =>
            utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? sUtbot3BuyColor : sUtbot3SellColor })
          );
        }
        if (sUtbot4Enabled) {
          calculateUTBot(displayCandles, sUtbot4Key, sUtbot4Atr).forEach(s =>
            utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? sUtbot4BuyColor : sUtbot4SellColor })
          );
        }
        if (sUtbot5Enabled) {
          calculateUTBot(displayCandles, sUtbot5Key, sUtbot5Atr).forEach(s =>
            utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? sUtbot5BuyColor : sUtbot5SellColor })
          );
        }
        if (sSu1Enabled) {
          shortUtbotSignals(displayCandles, sSu1Key, sSu1Atr, sSuTime, sSuCount).forEach(s =>
            utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? sSu1BuyColor : sSu1SellColor })
          );
        }
        if (sSu2Enabled) {
          shortUtbotSignals(displayCandles, sSu2Key, sSu2Atr, sSuTime, sSuCount).forEach(s =>
            utbotLabels.push({ time: s.time, type: s.type, color: s.type === "BUY" ? sSu2BuyColor : sSu2SellColor })
          );
        }

        labelPlugin.setData(
          displayCandles.map((c) => ({ time: c.time as number, high: c.high, low: c.low })),
          utbotLabels
        );

        st1Plugin.setColors(sSt1UpColor, sSt1DownColor);
        st2Plugin.setColors(sSt2UpColor, sSt2DownColor);
        st1Plugin.setData(sSt1Enabled ? calculateSuperTrend(displayCandles, sSt1Period, sSt1Mult) : []);
        st2Plugin.setData(sSt2Enabled ? calculateSuperTrend(displayCandles, sSt2Period, sSt2Mult) : []);

        pivotPlugin.setColors(sPivotPColor, sPivotRColor, sPivotSColor);
        const marketValidCandles = filterMarketHoursCandles(validCandles);
        pivotPlugin.setData(sPivotEnabled ? calculateDailyPivots(marketValidCandles, (symbolPivotDays.current[symbol] ??= new Map())) : []);
        lsPlugin.setData(sLsEnabled ? computeLiquiditySwings(marketValidCandles, sLsLen) : []);
        pivotPlugin.setZones(sPivotEnabled && sPivotZoneEnabled ? calculateATR(marketValidCandles, 14) : [], sPivotZoneMult);

        srmaPlugin.setColors(sSrmaBullColor, sSrmaBearColor, sSrmaNeutralColor);
        srmaPlugin.setData(sSrmaEnabled ? calculateSentimentRangeMA(displayCandles, {
          length: sSrmaLength,
          triggerSmoothing: sSrmaTrig,
          atrLength: sSrmaAtr,
          multiplier: sSrmaMult,
          rangeStyle: sSrmaRange,
          colorStyle: sSrmaColorStyle,
        }) : []);

        se1Line?.setData(sSeEnabled ? shortMaSeries(displayCandles, sSe1Period, sSeTime, sSeCount, sSeMaType) : []);
        se2Line?.setData(sSeEnabled ? shortMaSeries(displayCandles, sSe2Period, sSeTime, sSeCount, sSeMaType) : []);
        se1Line?.applyOptions({ color: sSe1Color });
        se2Line?.applyOptions({ color: sSe2Color });

        const inst = seriesInstances.current[symbol];
        const chart = chartInstances.current[symbol];
        if (chart && inst) {
          if (sMacdEnabled) {
            if (!inst.macd) {
              const pane = chart.addPane();
              const paneIdx = pane.paneIndex();
              inst.macd = {
                pane,
                hist: chart.addSeries(HistogramSeries, { color: "#26a69a", priceLineVisible: false, lastValueVisible: false }, paneIdx),
                macd: chart.addSeries(LineSeries, { color: "#2962ff", lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, paneIdx),
                signal: chart.addSeries(LineSeries, { color: "#ff6d00", lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, paneIdx),
              };
            }
            const m = calculateMACD(displayCandles, sMacdFast, sMacdSlow, sMacdSignal);
            inst.macd.macd.applyOptions({ color: sMacdLineColor });
            inst.macd.signal.applyOptions({ color: sMacdSignalColor });
            const histUp = hexToRgba(sMacdHistUpColor, 0.5);
            const histDown = hexToRgba(sMacdHistDownColor, 0.5);
            inst.macd.hist.setData(m.hist.map((h) => ({ ...h, color: h.value >= 0 ? histUp : histDown })));
            inst.macd.macd.setData(m.macd);
            inst.macd.signal.setData(m.signal);
          } else if (inst.macd) {
            chart.removePane(inst.macd.pane.paneIndex());
            inst.macd = null;
          }
          if (sAtrEnabled) {
            if (!inst.atr) {
              const pane = chart.addPane();
              inst.atr = {
                pane,
                atr: chart.addSeries(LineSeries, { color: sAtrColor, lineWidth: 1, priceLineVisible: false, lastValueVisible: true }, pane.paneIndex()),
              };
            }
            inst.atr.atr.applyOptions({ color: sAtrColor });
            inst.atr.atr.setData(calculateATR(validCandles, sAtrPeriod));
          } else if (inst.atr) {
            chart.removePane(inst.atr.pane.paneIndex());
            inst.atr = null;
          }
        }
      }
    });
  }, [symbolCandles, activeSymbols, heikenAshi, niftySignalBindings,
      sEma1Enabled, sEma1Period, sEma1Color, sEma2Enabled, sEma2Period, sEma2Color,
      sUtbot1Enabled, sUtbot1Key, sUtbot1Atr, sUtbot1BuyColor, sUtbot1SellColor,
      sUtbot2Enabled, sUtbot2Key, sUtbot2Atr, sUtbot2BuyColor, sUtbot2SellColor,
      sUtbot3Enabled, sUtbot3Key, sUtbot3Atr, sUtbot3BuyColor, sUtbot3SellColor,
      sUtbot4Enabled, sUtbot4Key, sUtbot4Atr, sUtbot4BuyColor, sUtbot4SellColor,
      sUtbot5Enabled, sUtbot5Key, sUtbot5Atr, sUtbot5BuyColor, sUtbot5SellColor,
      sSt1Enabled, sSt1Period, sSt1Mult, sSt1UpColor, sSt1DownColor,
      sSt2Enabled, sSt2Period, sSt2Mult, sSt2UpColor, sSt2DownColor,
      sSeEnabled, sSe1Period, sSe2Period, sSeTime, sSeCount, sSeMaType, sSe1Color, sSe2Color,
      sMacdEnabled, sMacdFast, sMacdSlow, sMacdSignal,
      sMacdLineColor, sMacdSignalColor, sMacdHistUpColor, sMacdHistDownColor,
      sSu1Enabled, sSu1Key, sSu1Atr, sSu1BuyColor, sSu1SellColor,
      sSu2Enabled, sSu2Key, sSu2Atr, sSu2BuyColor, sSu2SellColor,
      sSuTime, sSuCount,
      sSrmaEnabled, sSrmaLength, sSrmaTrig, sSrmaAtr, sSrmaMult, sSrmaRange, sSrmaColorStyle, sSrmaBullColor, sSrmaBearColor, sSrmaNeutralColor,
      sPivotEnabled, sPivotPColor, sPivotRColor, sPivotSColor,
      sLsEnabled, sLsLen,
      sAtrEnabled, sAtrPeriod, sAtrColor,
      sPivotZoneEnabled, sPivotZoneMult]);



  return (
    <div className="flex flex-col h-full overflow-hidden" style={{ scrollbarWidth: "thin", padding: 16, color: "var(--theme-popup-text)" }}>
      <div className="flex items-center gap-2 mb-6">
        <BarChart2 size={24} style={{ color: "var(--theme-popup-border)" }} />
        <h2 className="text-xl font-bold">Charts</h2>
      </div>

      <div className="flex-1 overflow-y-auto" style={{ scrollbarWidth: "thin" }}>
      {/* Nifty50 Section */}
      <div className="flex flex-col mb-8">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <span
              className="text-sm font-semibold cursor-pointer hover:underline"
              style={{ color: "var(--theme-popup-border)" }}
              title="Open full Nifty chart in new tab"
              onClick={() => window.open(`/chart?symbol=NIFTY50`, "_blank")}
            >
              NIFTY 50
            </span>
            <span
              className="inline-block w-2 h-2 rounded-full"
              style={{ background: nifty50Connected ? "#0a8a43" : "#d12b2b" }}
              title={nifty50Connected ? "Live" : "Disconnected"}
            />
            {nifty50Data.currentCandle && (
              <span className="text-xs" style={{ color: "var(--theme-popup-label)" }}>
                LTP: {nifty50Data.currentCandle.close} | {nifty50Data.completedCandles.length} candles
              </span>
            )}
          </div>
        </div>

        {/* NIFTY Indicators Bar (Always Visible) */}
        <div
          className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2 shrink-0 text-xs mb-1 rounded-t-lg"
          style={{ background: "rgba(0,0,0,0.05)", border: "1px solid var(--theme-popup-field-border)", borderBottom: "none" }}
        >
          <IndicatorMenu label="MA" enabledCount={Number(ema1Enabled) + Number(ema2Enabled) + Number(seEnabled) + Number(srmaEnabled)}>
            <div className="px-0.5 text-[9px] font-bold opacity-60 tracking-wider" style={{ color: "var(--theme-popup-label)" }}>EMA</div>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={ema1Enabled} onChange={(e) => setEma1Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-blue-500 cursor-pointer" />
              <span style={{ color: ema1Color }} className="w-11 text-[10px] font-bold">EMA 1</span>
              <NumericField
                value={ema1Period}
                onChange={setEma1Period}
                className="w-9 h-6 rounded text-center text-[10px] font-bold"
                style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
                fallback="10"
              />
              <input type="color" value={ema1Color} onChange={(e) => setEma1Color(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="EMA 1 color" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={ema2Enabled} onChange={(e) => setEma2Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-yellow-500 cursor-pointer" />
              <span style={{ color: ema2Color }} className="w-11 text-[10px] font-bold">EMA 2</span>
              <NumericField
                value={ema2Period}
                onChange={setEma2Period}
                className="w-9 h-6 rounded text-center text-[10px] font-bold"
                style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
                fallback="30"
              />
              <input type="color" value={ema2Color} onChange={(e) => setEma2Color(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="EMA 2 color" />
            </label>
            <div className="my-1 border-t" style={{ borderColor: "var(--theme-popup-field-border)" }} />
            <div className="px-0.5 text-[9px] font-bold opacity-60 tracking-wider" style={{ color: "var(--theme-popup-label)" }}>SHORT {seMaType.toUpperCase()}</div>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={seEnabled} onChange={(e) => setSeEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-purple-500 cursor-pointer" />
              <span style={{ color: se1Color }} className="w-9 text-[10px] font-bold">MA 1</span>
              <NumericField value={se1Period} onChange={setSe1Period} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="4" />
              <input type="color" value={se1Color} onChange={(e) => setSe1Color(e.target.value)} className="w-6 h-6 cursor-pointer" style={{ border: "none", background: "none", padding: 0 }} title="MA 1 color" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <span className="w-3.5" />
              <span style={{ color: se2Color }} className="w-9 text-[10px] font-bold">MA 2</span>
              <NumericField value={se2Period} onChange={setSe2Period} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="8" />
              <input type="color" value={se2Color} onChange={(e) => setSe2Color(e.target.value)} className="w-6 h-6 cursor-pointer" style={{ border: "none", background: "none", padding: 0 }} title="MA 2 color" />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">AT</span>
              <input
                value={seTime}
                onChange={(e) => setSeTime(e.target.value)}
                placeholder="LATEST"
                className="w-14 h-6 rounded text-center text-[10px] font-bold"
                style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">LAST</span>
              <NumericField value={seCount} onChange={setSeCount} className="w-10 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="30" />
              <span style={{ color: "var(--theme-popup-text)", fontSize: "10px", fontWeight: "bold" }}>CANDLES</span>
            </label>
            <label className="flex items-center gap-1.5">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">TYPE</span>
              <select
                value={seMaType}
                onChange={(e) => setSeMaType(e.target.value as ShortMaType)}
                className="h-6 rounded text-center text-[10px] font-bold px-1"
                style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
              >
                {SHORT_MA_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </label>
            <div className="my-1 border-t" style={{ borderColor: "var(--theme-popup-field-border)" }} />
            <div className="px-0.5 text-[9px] font-bold opacity-60 tracking-wider" style={{ color: "var(--theme-popup-label)" }}>SR MA</div>
            <div className="flex items-center gap-1.5 px-0.5 text-[8px] font-bold opacity-60">
              <span className="w-3.5" />
              <span className="w-10">NAME</span>
              <span className="w-8 text-center">LEN</span>
              <span className="w-8 text-center">TRIG</span>
              <span className="w-8 text-center">ATR</span>
              <span className="w-8 text-center">MULT</span>
            </div>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={srmaEnabled} onChange={(e) => setSrmaEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-emerald-500 cursor-pointer" />
              <span style={{ color: srmaBullColor }} className="w-10 text-[10px] font-bold">SRMA</span>
              <NumericField value={srmaLength} onChange={setSrmaLength} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="20" />
              <NumericField value={srmaTrig} onChange={setSrmaTrig} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="4" />
              <NumericField value={srmaAtr} onChange={setSrmaAtr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="200" />
              <NumericField value={srmaMult} onChange={setSrmaMult} allowDecimal className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="6" />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-10 text-[10px] font-bold">RANGE</span>
              <select
                value={srmaRange}
                onChange={(e) => setSrmaRange(e.target.value as "body" | "wick")}
                className="h-6 rounded text-center text-[10px] font-bold px-1"
                style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
              >
                <option value="body">BODY</option>
                <option value="wick">WICK</option>
              </select>
              <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold ml-1">COLOR</span>
              <select
                value={srmaColorStyle}
                onChange={(e) => setSrmaColorStyle(e.target.value as "direction" | "cross" | "solid")}
                className="h-6 rounded text-center text-[10px] font-bold px-1"
                style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
              >
                <option value="direction">DIRECTION</option>
                <option value="cross">CROSS</option>
                <option value="solid">SOLID</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-10 text-[10px] font-bold">COLORS</span>
              <input type="color" value={srmaBullColor} onChange={(e) => setSrmaBullColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="SR MA bullish color" />
              <input type="color" value={srmaBearColor} onChange={(e) => setSrmaBearColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="SR MA bearish color" />
              <input type="color" value={srmaNeutralColor} onChange={(e) => setSrmaNeutralColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="SR MA neutral color" />
            </label>
          </IndicatorMenu>
          <IndicatorMenu label="UTBOT" enabledCount={Number(utbot1Enabled) + Number(utbot2Enabled) + Number(utbot3Enabled) + Number(utbot4Enabled) + Number(utbot5Enabled)}>
            <div className="flex items-center gap-1.5 px-0.5 text-[8px] font-bold opacity-60">
              <span className="w-3.5" />
              <span className="w-14">NAME</span>
              <span className="w-8 text-center">KEY</span>
              <span className="w-8 text-center">ATR</span>
              <span className="w-5 text-center">BUY</span>
              <span className="w-5 text-center">SELL</span>
            </div>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={utbot1Enabled} onChange={(e) => setUtbot1Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-purple-500 cursor-pointer" />
              <span className="w-14 text-[10px] font-bold" style={{ color: utbot1BuyColor }}>UTBOT 1</span>
              <NumericField value={utbot1Key} onChange={setUtbot1Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="2" />
              <NumericField value={utbot1Atr} onChange={setUtbot1Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
              <input type="color" value={utbot1BuyColor} onChange={(e) => setUtbot1BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 1 BUY color" />
              <input type="color" value={utbot1SellColor} onChange={(e) => setUtbot1SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 1 SELL color" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={utbot2Enabled} onChange={(e) => setUtbot2Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-cyan-500 cursor-pointer" />
              <span className="w-14 text-[10px] font-bold" style={{ color: utbot2BuyColor }}>UTBOT 2</span>
              <NumericField value={utbot2Key} onChange={setUtbot2Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="3" />
              <NumericField value={utbot2Atr} onChange={setUtbot2Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
              <input type="color" value={utbot2BuyColor} onChange={(e) => setUtbot2BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 2 BUY color" />
              <input type="color" value={utbot2SellColor} onChange={(e) => setUtbot2SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 2 SELL color" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={utbot3Enabled} onChange={(e) => setUtbot3Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-green-500 cursor-pointer" />
              <span className="w-14 text-[10px] font-bold" style={{ color: utbot3BuyColor }}>UTBOT 3</span>
              <NumericField value={utbot3Key} onChange={setUtbot3Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="4" />
              <NumericField value={utbot3Atr} onChange={setUtbot3Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
              <input type="color" value={utbot3BuyColor} onChange={(e) => setUtbot3BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 3 BUY color" />
              <input type="color" value={utbot3SellColor} onChange={(e) => setUtbot3SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 3 SELL color" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={utbot4Enabled} onChange={(e) => setUtbot4Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-blue-600 cursor-pointer" />
              <span className="w-14 text-[10px] font-bold" style={{ color: utbot4BuyColor }}>UTBOT 4</span>
              <NumericField value={utbot4Key} onChange={setUtbot4Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="3" />
              <NumericField value={utbot4Atr} onChange={setUtbot4Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="300" />
              <input type="color" value={utbot4BuyColor} onChange={(e) => setUtbot4BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 4 BUY color" />
              <input type="color" value={utbot4SellColor} onChange={(e) => setUtbot4SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 4 SELL color" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={utbot5Enabled} onChange={(e) => setUtbot5Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-[#005050] cursor-pointer" />
              <span className="w-14 text-[10px] font-bold" style={{ color: utbot5BuyColor }}>UTBOT 5</span>
              <NumericField value={utbot5Key} onChange={setUtbot5Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="1" />
              <NumericField value={utbot5Atr} onChange={setUtbot5Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="300" />
              <input type="color" value={utbot5BuyColor} onChange={(e) => setUtbot5BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 5 BUY color" />
              <input type="color" value={utbot5SellColor} onChange={(e) => setUtbot5SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 5 SELL color" />
            </label>
          </IndicatorMenu>
          <IndicatorMenu label="SUPERTREND" enabledCount={Number(st1Enabled) + Number(st2Enabled)}>
            <div className="flex items-center gap-1.5 px-0.5 text-[8px] font-bold opacity-60">
              <span className="w-3.5" />
              <span className="w-8">NAME</span>
              <span className="w-8 text-center">ATR</span>
              <span className="w-8 text-center">MULT</span>
              <span className="w-5 text-center">UP</span>
              <span className="w-5 text-center">DOWN</span>
            </div>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={st1Enabled} onChange={(e) => setSt1Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-green-600 cursor-pointer" />
              <span className="w-8 text-[10px] font-bold" style={{ color: st1UpColor }}>ST 1</span>
              <NumericField value={st1Period} onChange={setSt1Period} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
              <NumericField value={st1Mult} onChange={setSt1Mult} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="3" />
              <input type="color" value={st1UpColor} onChange={(e) => setSt1UpColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ST 1 Up trend color" />
              <input type="color" value={st1DownColor} onChange={(e) => setSt1DownColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ST 1 Down trend color" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={st2Enabled} onChange={(e) => setSt2Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-emerald-500 cursor-pointer" />
              <span className="w-8 text-[10px] font-bold" style={{ color: st2UpColor }}>ST 2</span>
              <NumericField value={st2Period} onChange={setSt2Period} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
              <NumericField value={st2Mult} onChange={setSt2Mult} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="3" />
              <input type="color" value={st2UpColor} onChange={(e) => setSt2UpColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ST 2 Up trend color" />
              <input type="color" value={st2DownColor} onChange={(e) => setSt2DownColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ST 2 Down trend color" />
            </label>
          </IndicatorMenu>
          <IndicatorMenu label="SHORT UTB" enabledCount={Number(su1Enabled) + Number(su2Enabled)}>
            <div className="flex items-center gap-1.5 px-0.5 text-[8px] font-bold opacity-60">
              <span className="w-3.5" />
              <span className="w-14">NAME</span>
              <span className="w-8 text-center">KEY</span>
              <span className="w-8 text-center">ATR</span>
              <span className="w-5 text-center">BUY</span>
              <span className="w-5 text-center">SELL</span>
            </div>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={su1Enabled} onChange={(e) => setSu1Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-sky-500 cursor-pointer" />
              <span className="w-14 text-[10px] font-bold" style={{ color: su1BuyColor }}>UTB 1</span>
              <NumericField value={su1Key} onChange={setSu1Key} allowDecimal className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="0.5" />
              <NumericField value={su1Atr} onChange={setSu1Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
              <input type="color" value={su1BuyColor} onChange={(e) => setSu1BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTB 1 BUY color" />
              <input type="color" value={su1SellColor} onChange={(e) => setSu1SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTB 1 SELL color" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={su2Enabled} onChange={(e) => setSu2Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-lime-500 cursor-pointer" />
              <span className="w-14 text-[10px] font-bold" style={{ color: su2BuyColor }}>UTB 2</span>
              <NumericField value={su2Key} onChange={setSu2Key} allowDecimal className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="0.75" />
              <NumericField value={su2Atr} onChange={setSu2Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
              <input type="color" value={su2BuyColor} onChange={(e) => setSu2BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTB 2 BUY color" />
              <input type="color" value={su2SellColor} onChange={(e) => setSu2SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTB 2 SELL color" />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">AT</span>
              <input
                value={suTime}
                onChange={(e) => setSuTime(e.target.value)}
                placeholder="LATEST"
                className="w-14 h-6 rounded text-center text-[10px] font-bold"
                style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">LAST</span>
              <NumericField value={suCount} onChange={setSuCount} className="w-10 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="30" />
              <span style={{ color: "var(--theme-popup-text)", fontSize: "10px", fontWeight: "bold" }}>CANDLES</span>
            </label>
          </IndicatorMenu>
          <IndicatorMenu label="PIVOT" enabledCount={Number(pivotEnabled)}>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={pivotEnabled} onChange={(e) => setPivotEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-blue-500 cursor-pointer" />
              <span style={{ color: pivotPColor }} className="w-11 text-[10px] font-bold">PIVOT</span>
              <span className="text-[10px] font-bold" style={{ color: "var(--theme-popup-label)" }}>DAILY</span>
            </label>
            <label className="flex items-center gap-1.5">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-11 text-[10px] font-bold">COLORS</span>
              <input type="color" value={pivotPColor} onChange={(e) => setPivotPColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Pivot (P) line color" />
              <input type="color" value={pivotRColor} onChange={(e) => setPivotRColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Resistance (R1–R3) color" />
              <input type="color" value={pivotSColor} onChange={(e) => setPivotSColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Support (S1–S3) color" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={pivotZoneEnabled} disabled={!pivotEnabled} onChange={(e) => setPivotZoneEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-blue-500 cursor-pointer" />
              <span style={{ color: "var(--theme-popup-text)" }} className="text-[10px] font-bold">PIVOT ATR ZONE</span>
              <span style={{ color: "var(--theme-popup-label)" }} className="text-[10px] font-bold">±</span>
              <NumericField value={pivotZoneMult} onChange={setPivotZoneMult} allowDecimal className="w-10 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="0.3" />
              <span style={{ color: "var(--theme-popup-label)" }} className="text-[10px] font-bold">×ATR(14)</span>
            </label>
          </IndicatorMenu>
          <IndicatorMenu label="LIQ SWING" enabledCount={Number(lsEnabled)}>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={lsEnabled} onChange={(e) => setLsEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-rose-500 cursor-pointer" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-11 text-[10px] font-bold">LIQ SWING</span>
              <span className="text-[10px] font-bold" style={{ color: "var(--theme-popup-label)" }}>LB</span>
              <NumericField value={lsLen} onChange={setLsLen} className="w-10 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="14" />
            </label>
          </IndicatorMenu>
          <IndicatorMenu label="MACD" enabledCount={Number(macdEnabled)}>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={macdEnabled} onChange={(e) => setMacdEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-sky-500 cursor-pointer" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-11 text-[10px] font-bold">FAST</span>
              <NumericField value={macdFast} onChange={setMacdFast} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="12" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-11 text-[10px] font-bold">SLOW</span>
              <NumericField value={macdSlow} onChange={setMacdSlow} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="26" />
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-11 text-[10px] font-bold">SIG</span>
              <NumericField value={macdSignal} onChange={setMacdSignal} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="9" />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="w-3.5" />
              <span style={{ color: "var(--theme-popup-text)" }} className="w-11 text-[10px] font-bold">COLORS</span>
              <input type="color" value={macdLineColor} onChange={(e) => setMacdLineColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="MACD line" />
              <input type="color" value={macdSignalColor} onChange={(e) => setMacdSignalColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Signal line" />
              <input type="color" value={macdHistUpColor} onChange={(e) => setMacdHistUpColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Histogram up" />
              <input type="color" value={macdHistDownColor} onChange={(e) => setMacdHistDownColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Histogram down" />
            </label>
          </IndicatorMenu>
          <IndicatorMenu label="ATR" enabledCount={Number(atrEnabled)}>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={atrEnabled} onChange={(e) => setAtrEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-amber-500 cursor-pointer" />
              <span style={{ color: atrColor }} className="w-11 text-[10px] font-bold">ATR</span>
              <NumericField value={atrPeriod} onChange={setAtrPeriod} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="14" />
              <input type="color" value={atrColor} onChange={(e) => setAtrColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ATR color" />
            </label>
          </IndicatorMenu>

          <div className="flex items-center gap-0.5 ml-auto border-l border-black/10 pl-4">
            {[1, 3, 5, 10, 15].map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setNiftyTf(m)}
                className="px-1.5 h-5 rounded text-[9px] font-bold"
                style={{
                  background: niftyTf === m ? "var(--theme-popup-border)" : "transparent",
                  color: niftyTf === m ? "#fff" : "var(--theme-popup-text)",
                  border: "1px solid var(--theme-popup-field-border)",
                  opacity: niftyTf === m ? 1 : 0.55,
                }}
                title={`${m}-minute candles`}
              >
                {m}m
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1.5 border-l border-black/10 pl-4">
            <span className="text-[9px] font-bold opacity-50" style={{ color: "var(--theme-popup-text)" }}>HEIKEN ASHI</span>
            <button type="button" onClick={() => setNiftyHeikenAshi(!niftyHeikenAshi)} style={{
              width: 32, height: 18, borderRadius: 9,
              background: niftyHeikenAshi ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
              position: "relative", transition: "background 0.2s", border: "none", cursor: "pointer",
            }}>
              <span style={{ position: "absolute", top: 2, left: niftyHeikenAshi ? 16 : 2, width: 14, height: 14, borderRadius: "50%", background: "#fff", transition: "left 0.2s" }} />
            </button>
          </div>
        </div>

        {nifty50Data.completedCandles.length === 0 && !nifty50Data.currentCandle ? (
          <div className="text-xs py-8 text-center rounded-b-lg" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)" }}>
            {nifty50Connected ? "Waiting for Nifty50 data..." : "Connecting to Nifty50 feed..."}
          </div>
        ) : (
          <div
            ref={nifty50ChartRef}
            className="w-full rounded-b-lg overflow-hidden"
            style={{ height: "calc(100vh - 280px)", minHeight: 450, background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)" }}
          />
        )}
      </div>

      {/* Strategy Charts Section */}
      {activeSymbols.size > 0 && (
        <div className="flex flex-col mb-4">
          {/* Sticky Toolbar Header: Strategy Chart Status + Indicator Bar */}
          <div
            className="sticky top-0 z-20 pb-2"
            style={{ background: "var(--theme-card-white)" }}
          >
            <div className="flex items-center justify-between mb-2 pt-1">
              <h3 className="text-sm font-semibold" style={{ color: "var(--theme-popup-text)" }}>Strategy Chart Status</h3>
              <button
                onClick={() => setRefreshKey(k => k + 1)}
                className="p-1.5 rounded-full transition hover:opacity-80"
                style={{ background: "var(--theme-popup-border)", color: "#fff" }}
                title="Refresh charts"
                disabled={spinning}
              >
                <RefreshCw size={14} className={spinning ? "animate-spin" : ""} />
              </button>
            </div>

            {/* Strategy Indicators Bar (Always Visible) */}
            <div
              className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2 shrink-0 text-xs mb-1 rounded-t-lg"
              style={{ background: "rgba(0,0,0,0.05)", border: "1px solid var(--theme-popup-field-border)", borderBottom: "none" }}
            >
            <IndicatorMenu label="MA" enabledCount={Number(sEma1Enabled) + Number(sEma2Enabled) + Number(sSeEnabled) + Number(sSrmaEnabled)}>
              <div className="px-0.5 text-[9px] font-bold opacity-60 tracking-wider" style={{ color: "var(--theme-popup-label)" }}>EMA</div>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sEma1Enabled} onChange={(e) => setSEma1Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-blue-500 cursor-pointer" />
                <span style={{ color: sEma1Color }} className="w-11 text-[10px] font-bold">EMA 1</span>
                <NumericField value={sEma1Period} onChange={setSEma1Period} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
                <input type="color" value={sEma1Color} onChange={(e) => setSEma1Color(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="EMA 1 color" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sEma2Enabled} onChange={(e) => setSEma2Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-yellow-500 cursor-pointer" />
                <span style={{ color: sEma2Color }} className="w-11 text-[10px] font-bold">EMA 2</span>
                <NumericField value={sEma2Period} onChange={setSEma2Period} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="20" />
                <input type="color" value={sEma2Color} onChange={(e) => setSEma2Color(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="EMA 2 color" />
              </label>
              <div className="my-1 border-t" style={{ borderColor: "var(--theme-popup-field-border)" }} />
              <div className="px-0.5 text-[9px] font-bold opacity-60 tracking-wider" style={{ color: "var(--theme-popup-label)" }}>SHORT {sSeMaType.toUpperCase()}</div>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sSeEnabled} onChange={(e) => setSSeEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-purple-500 cursor-pointer" />
                <span style={{ color: sSe1Color }} className="w-9 text-[10px] font-bold">MA 1</span>
                <NumericField value={sSe1Period} onChange={setSSe1Period} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="4" />
                <input type="color" value={sSe1Color} onChange={(e) => setSSe1Color(e.target.value)} className="w-6 h-6 cursor-pointer" style={{ border: "none", background: "none", padding: 0 }} title="MA 1 color" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <span className="w-3.5" />
                <span style={{ color: sSe2Color }} className="w-9 text-[10px] font-bold">MA 2</span>
                <NumericField value={sSe2Period} onChange={setSSe2Period} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="8" />
                <input type="color" value={sSe2Color} onChange={(e) => setSSe2Color(e.target.value)} className="w-6 h-6 cursor-pointer" style={{ border: "none", background: "none", padding: 0 }} title="MA 2 color" />
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">AT</span>
                <input
                  value={sSeTime}
                  onChange={(e) => setSSeTime(e.target.value)}
                  placeholder="LATEST"
                  className="w-14 h-6 rounded text-center text-[10px] font-bold"
                  style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
                />
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">LAST</span>
                <NumericField value={sSeCount} onChange={setSSeCount} className="w-10 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="30" />
                <span style={{ color: "var(--theme-popup-text)", fontSize: "10px", fontWeight: "bold" }}>CANDLES</span>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">TYPE</span>
                <select
                  value={sSeMaType}
                  onChange={(e) => setSSeMaType(e.target.value as ShortMaType)}
                  className="h-6 rounded text-center text-[10px] font-bold px-1"
                  style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
                >
                  {SHORT_MA_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                </select>
              </label>
              <div className="my-1 border-t" style={{ borderColor: "var(--theme-popup-field-border)" }} />
              <div className="px-0.5 text-[9px] font-bold opacity-60 tracking-wider" style={{ color: "var(--theme-popup-label)" }}>SR MA</div>
              <div className="flex items-center gap-1.5 px-0.5 text-[8px] font-bold opacity-60">
                <span className="w-3.5" />
                <span className="w-10">NAME</span>
                <span className="w-8 text-center">LEN</span>
                <span className="w-8 text-center">TRIG</span>
                <span className="w-8 text-center">ATR</span>
                <span className="w-8 text-center">MULT</span>
              </div>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sSrmaEnabled} onChange={(e) => setSSrmaEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-emerald-500 cursor-pointer" />
                <span style={{ color: sSrmaBullColor }} className="w-10 text-[10px] font-bold">SRMA</span>
                <NumericField value={sSrmaLength} onChange={setSSrmaLength} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="20" />
                <NumericField value={sSrmaTrig} onChange={setSSrmaTrig} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="4" />
                <NumericField value={sSrmaAtr} onChange={setSSrmaAtr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="200" />
                <NumericField value={sSrmaMult} onChange={setSSrmaMult} allowDecimal className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="6" />
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)" }} className="w-10 text-[10px] font-bold">RANGE</span>
                <select
                  value={sSrmaRange}
                  onChange={(e) => setSSrmaRange(e.target.value as "body" | "wick")}
                  className="h-6 rounded text-center text-[10px] font-bold px-1"
                  style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
                >
                  <option value="body">BODY</option>
                  <option value="wick">WICK</option>
                </select>
                <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold ml-1">COLOR</span>
                <select
                  value={sSrmaColorStyle}
                  onChange={(e) => setSSrmaColorStyle(e.target.value as "direction" | "cross" | "solid")}
                  className="h-6 rounded text-center text-[10px] font-bold px-1"
                  style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
                >
                  <option value="direction">DIRECTION</option>
                  <option value="cross">CROSS</option>
                  <option value="solid">SOLID</option>
                </select>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)" }} className="w-10 text-[10px] font-bold">COLORS</span>
                <input type="color" value={sSrmaBullColor} onChange={(e) => setSSrmaBullColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="SR MA bullish color" />
                <input type="color" value={sSrmaBearColor} onChange={(e) => setSSrmaBearColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="SR MA bearish color" />
                <input type="color" value={sSrmaNeutralColor} onChange={(e) => setSSrmaNeutralColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="SR MA neutral color" />
              </label>
            </IndicatorMenu>
            <IndicatorMenu label="UTBOT" enabledCount={Number(sUtbot1Enabled) + Number(sUtbot2Enabled) + Number(sUtbot3Enabled) + Number(sUtbot4Enabled) + Number(sUtbot5Enabled)}>
              <div className="flex items-center gap-1.5 px-0.5 text-[8px] font-bold opacity-60">
                <span className="w-3.5" />
                <span className="w-14">NAME</span>
                <span className="w-8 text-center">KEY</span>
                <span className="w-8 text-center">ATR</span>
                <span className="w-5 text-center">BUY</span>
                <span className="w-5 text-center">SELL</span>
              </div>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sUtbot1Enabled} onChange={(e) => setSUtbot1Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-purple-500 cursor-pointer" />
                <span className="w-14 text-[10px] font-bold" style={{ color: sUtbot1BuyColor }}>UTBOT 1</span>
                <NumericField value={sUtbot1Key} onChange={setSUtbot1Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="2" />
                <NumericField value={sUtbot1Atr} onChange={setSUtbot1Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
                <input type="color" value={sUtbot1BuyColor} onChange={(e) => setSUtbot1BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 1 BUY color" />
                <input type="color" value={sUtbot1SellColor} onChange={(e) => setSUtbot1SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 1 SELL color" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sUtbot2Enabled} onChange={(e) => setSUtbot2Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-cyan-500 cursor-pointer" />
                <span className="w-14 text-[10px] font-bold" style={{ color: sUtbot2BuyColor }}>UTBOT 2</span>
                <NumericField value={sUtbot2Key} onChange={setSUtbot2Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="3" />
                <NumericField value={sUtbot2Atr} onChange={setSUtbot2Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
                <input type="color" value={sUtbot2BuyColor} onChange={(e) => setSUtbot2BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 2 BUY color" />
                <input type="color" value={sUtbot2SellColor} onChange={(e) => setSUtbot2SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 2 SELL color" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sUtbot3Enabled} onChange={(e) => setSUtbot3Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-green-500 cursor-pointer" />
                <span className="w-14 text-[10px] font-bold" style={{ color: sUtbot3BuyColor }}>UTBOT 3</span>
                <NumericField value={sUtbot3Key} onChange={setSUtbot3Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="4" />
                <NumericField value={sUtbot3Atr} onChange={setSUtbot3Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
                <input type="color" value={sUtbot3BuyColor} onChange={(e) => setSUtbot3BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 3 BUY color" />
                <input type="color" value={sUtbot3SellColor} onChange={(e) => setSUtbot3SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 3 SELL color" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sUtbot4Enabled} onChange={(e) => setSUtbot4Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-blue-600 cursor-pointer" />
                <span className="w-14 text-[10px] font-bold" style={{ color: sUtbot4BuyColor }}>UTBOT 4</span>
                <NumericField value={sUtbot4Key} onChange={setSUtbot4Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="3" />
                <NumericField value={sUtbot4Atr} onChange={setSUtbot4Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="300" />
                <input type="color" value={sUtbot4BuyColor} onChange={(e) => setSUtbot4BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 4 BUY color" />
                <input type="color" value={sUtbot4SellColor} onChange={(e) => setSUtbot4SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 4 SELL color" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sUtbot5Enabled} onChange={(e) => setSUtbot5Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-[#005050] cursor-pointer" />
                <span className="w-14 text-[10px] font-bold" style={{ color: sUtbot5BuyColor }}>UTBOT 5</span>
                <NumericField value={sUtbot5Key} onChange={setSUtbot5Key} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="1" />
                <NumericField value={sUtbot5Atr} onChange={setSUtbot5Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="300" />
                <input type="color" value={sUtbot5BuyColor} onChange={(e) => setSUtbot5BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 5 BUY color" />
                <input type="color" value={sUtbot5SellColor} onChange={(e) => setSUtbot5SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTBOT 5 SELL color" />
              </label>
            </IndicatorMenu>
            <IndicatorMenu label="SUPERTREND" enabledCount={Number(sSt1Enabled) + Number(sSt2Enabled)}>
              <div className="flex items-center gap-1.5 px-0.5 text-[8px] font-bold opacity-60">
                <span className="w-3.5" />
                <span className="w-8">NAME</span>
                <span className="w-8 text-center">ATR</span>
                <span className="w-8 text-center">MULT</span>
                <span className="w-5 text-center">UP</span>
                <span className="w-5 text-center">DOWN</span>
              </div>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sSt1Enabled} onChange={(e) => setSSt1Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-green-600 cursor-pointer" />
                <span className="w-8 text-[10px] font-bold" style={{ color: sSt1UpColor }}>ST 1</span>
                <NumericField value={sSt1Period} onChange={setSSt1Period} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
                <NumericField value={sSt1Mult} onChange={setSSt1Mult} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="3" />
                <input type="color" value={sSt1UpColor} onChange={(e) => setSSt1UpColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ST 1 Up trend color" />
                <input type="color" value={sSt1DownColor} onChange={(e) => setSSt1DownColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ST 1 Down trend color" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sSt2Enabled} onChange={(e) => setSSt2Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-emerald-500 cursor-pointer" />
                <span className="w-8 text-[10px] font-bold" style={{ color: sSt2UpColor }}>ST 2</span>
                <NumericField value={sSt2Period} onChange={setSSt2Period} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
                <NumericField value={sSt2Mult} onChange={setSSt2Mult} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="3" />
                <input type="color" value={sSt2UpColor} onChange={(e) => setSSt2UpColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ST 2 Up trend color" />
                <input type="color" value={sSt2DownColor} onChange={(e) => setSSt2DownColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ST 2 Down trend color" />
              </label>
            </IndicatorMenu>
            <IndicatorMenu label="SHORT UTB" enabledCount={Number(sSu1Enabled) + Number(sSu2Enabled)}>
              <div className="flex items-center gap-1.5 px-0.5 text-[8px] font-bold opacity-60">
                <span className="w-3.5" />
                <span className="w-14">NAME</span>
                <span className="w-8 text-center">KEY</span>
                <span className="w-8 text-center">ATR</span>
                <span className="w-5 text-center">BUY</span>
                <span className="w-5 text-center">SELL</span>
              </div>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sSu1Enabled} onChange={(e) => setSSu1Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-sky-500 cursor-pointer" />
                <span className="w-14 text-[10px] font-bold" style={{ color: sSu1BuyColor }}>UTB 1</span>
                <NumericField value={sSu1Key} onChange={setSSu1Key} allowDecimal className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="0.5" />
                <NumericField value={sSu1Atr} onChange={setSSu1Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
                <input type="color" value={sSu1BuyColor} onChange={(e) => setSSu1BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTB 1 BUY color" />
                <input type="color" value={sSu1SellColor} onChange={(e) => setSSu1SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTB 1 SELL color" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sSu2Enabled} onChange={(e) => setSSu2Enabled(e.target.checked)} className="h-3.5 w-3.5 accent-lime-500 cursor-pointer" />
                <span className="w-14 text-[10px] font-bold" style={{ color: sSu2BuyColor }}>UTB 2</span>
                <NumericField value={sSu2Key} onChange={setSSu2Key} allowDecimal className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="0.75" />
                <NumericField value={sSu2Atr} onChange={setSSu2Atr} className="w-8 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="10" />
                <input type="color" value={sSu2BuyColor} onChange={(e) => setSSu2BuyColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTB 2 BUY color" />
                <input type="color" value={sSu2SellColor} onChange={(e) => setSSu2SellColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="UTB 2 SELL color" />
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">AT</span>
                <input
                  value={sSuTime}
                  onChange={(e) => setSSuTime(e.target.value)}
                  placeholder="LATEST"
                  className="w-14 h-6 rounded text-center text-[10px] font-bold"
                  style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }}
                />
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)" }} className="w-9 text-[10px] font-bold">LAST</span>
                <NumericField value={sSuCount} onChange={setSSuCount} className="w-10 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="30" />
                <span style={{ color: "var(--theme-popup-text)", fontSize: "10px", fontWeight: "bold" }}>CANDLES</span>
              </label>
            </IndicatorMenu>
            <IndicatorMenu label="PIVOT" enabledCount={Number(sPivotEnabled)}>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sPivotEnabled} onChange={(e) => setSPivotEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-blue-500 cursor-pointer" />
                <span style={{ color: sPivotPColor }} className="w-11 text-[10px] font-bold">PIVOT</span>
                <span className="text-[10px] font-bold" style={{ color: "var(--theme-popup-label)" }}>DAILY</span>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)" }} className="w-11 text-[10px] font-bold">COLORS</span>
                <input type="color" value={sPivotPColor} onChange={(e) => setSPivotPColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Pivot (P) line color" />
                <input type="color" value={sPivotRColor} onChange={(e) => setSPivotRColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Resistance (R1–R3) color" />
                <input type="color" value={sPivotSColor} onChange={(e) => setSPivotSColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Support (S1–S3) color" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sPivotZoneEnabled} disabled={!sPivotEnabled} onChange={(e) => setSPivotZoneEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-blue-500 cursor-pointer" />
                <span style={{ color: "var(--theme-popup-text)" }} className="text-[10px] font-bold">PIVOT ATR ZONE</span>
                <span style={{ color: "var(--theme-popup-label)" }} className="text-[10px] font-bold">±</span>
                <NumericField value={sPivotZoneMult} onChange={setSPivotZoneMult} allowDecimal className="w-10 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="0.3" />
                <span style={{ color: "var(--theme-popup-label)" }} className="text-[10px] font-bold">×ATR(14)</span>
              </label>
            </IndicatorMenu>
            <IndicatorMenu label="LIQ SWING" enabledCount={Number(sLsEnabled)}>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sLsEnabled} onChange={(e) => setSLsEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-rose-500 cursor-pointer" />
                <span style={{ color: "var(--theme-popup-text)" }} className="w-11 text-[10px] font-bold">LIQ SWING</span>
                <span className="text-[10px] font-bold" style={{ color: "var(--theme-popup-label)" }}>LB</span>
                <NumericField value={sLsLen} onChange={setSLsLen} className="w-10 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="14" />
              </label>
            </IndicatorMenu>
            <IndicatorMenu label="MACD" enabledCount={Number(sMacdEnabled)}>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sMacdEnabled} onChange={(e) => setSMacdEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-sky-500 cursor-pointer" />
                <span style={{ color: "var(--theme-popup-text)", fontSize: "10px", fontWeight: "bold" }}>FAST</span>
                <NumericField value={sMacdFast} onChange={setSMacdFast} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="12" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)", fontSize: "10px", fontWeight: "bold" }}>SLOW</span>
                <NumericField value={sMacdSlow} onChange={setSMacdSlow} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="26" />
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)", fontSize: "10px", fontWeight: "bold" }}>SIG</span>
                <NumericField value={sMacdSignal} onChange={setSMacdSignal} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="9" />
              </label>
              <label className="flex items-center gap-1.5">
                <span className="w-3.5" />
                <span style={{ color: "var(--theme-popup-text)", fontSize: "10px", fontWeight: "bold" }}>COLORS</span>
                <input type="color" value={sMacdLineColor} onChange={(e) => setSMacdLineColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="MACD line" />
                <input type="color" value={sMacdSignalColor} onChange={(e) => setSMacdSignalColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Signal line" />
                <input type="color" value={sMacdHistUpColor} onChange={(e) => setSMacdHistUpColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Histogram up" />
                <input type="color" value={sMacdHistDownColor} onChange={(e) => setSMacdHistDownColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="Histogram down" />
              </label>
            </IndicatorMenu>
            <IndicatorMenu label="ATR" enabledCount={Number(sAtrEnabled)}>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={sAtrEnabled} onChange={(e) => setSAtrEnabled(e.target.checked)} className="h-3.5 w-3.5 accent-amber-500 cursor-pointer" />
                <span style={{ color: sAtrColor }} className="w-11 text-[10px] font-bold">ATR</span>
                <NumericField value={sAtrPeriod} onChange={setSAtrPeriod} className="w-9 h-6 rounded text-center text-[10px] font-bold" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)", color: "var(--theme-popup-text)" }} fallback="14" />
                <input type="color" value={sAtrColor} onChange={(e) => setSAtrColor(e.target.value)} className="w-5 h-5 rounded cursor-pointer border-0 p-0 bg-transparent" title="ATR color" />
              </label>
            </IndicatorMenu>

            <div className="flex items-center gap-1.5 ml-auto border-l border-black/10 pl-4">
              <span className="text-[9px] font-bold opacity-50" style={{ color: "var(--theme-popup-text)" }}>HEIKEN ASHI</span>
              <button type="button" onClick={() => setHeikenAshi(!heikenAshi)} style={{
                width: 32, height: 18, borderRadius: 9,
                background: heikenAshi ? "var(--theme-toggle-on, var(--theme-popup-border))" : "var(--theme-toggle-off, var(--theme-popup-field-border))",
                position: "relative", transition: "background 0.2s", border: "none", cursor: "pointer",
              }}>
                <span style={{ position: "absolute", top: 2, left: heikenAshi ? 16 : 2, width: 14, height: 14, borderRadius: "50%", background: "#fff", transition: "left 0.2s" }} />
              </button>
            </div>
          </div>
          </div>

          {error ? (
            <div className="text-sm py-8 text-center rounded-b-lg" style={{ background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)" }}>{error}</div>
          ) : (
            <div className="flex flex-col gap-8">
              {[...activeSymbols].slice(0, 8).map((symbol) => {
                const hasData = symbolCandles[symbol] && symbolCandles[symbol].length > 0;
                return (
                  <div key={symbol}>
                    <div className="text-xs font-semibold mb-1 truncate px-1" style={{ color: "var(--theme-popup-border)" }}>
                      <span>{symbol}</span>
                      {hasData && (
                        <span className="ml-2 font-normal opacity-50">
                          ({symbolCandles[symbol]?.length || 0} candles{niftySignalBindings[symbol] ? ` · ${niftySignalBindings[symbol]}` : ""})
                        </span>
                      )}
                    </div>
                    {hasData ? (
                      <div
                        ref={(el) => { chartRefs.current[symbol] = el; }}
                        className="w-full rounded-b-lg overflow-hidden"
                        style={{ height: 450, background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)" }}
                      />
                    ) : (
                      <div
                        className="w-full rounded-b-lg flex items-center justify-center gap-2"
                        style={{ height: 450, background: "var(--theme-popup-field-bg)", border: "1px solid var(--theme-popup-field-border)" }}
                      >
                        <Loader2 size={16} className="animate-spin" style={{ color: "var(--theme-popup-label)" }} />
                        <span className="text-xs" style={{ color: "var(--theme-popup-label)" }}>Loading chart...</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}
