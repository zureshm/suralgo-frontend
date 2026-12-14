"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { UserCircle, Loader2, HelpCircle, ArrowLeftRight } from "lucide-react";

// ── Broker types & configuration ───────────────────────────────────────────

type BrokerType = "angelone" | "flattrade" | "zerodha";

const ANGELONE_API =
  process.env.NEXT_PUBLIC_TRADE_EXECUTION_URL || "http://localhost:5000";
const FLATTRADE_API =
  process.env.NEXT_PUBLIC_FLATTRADE_EXECUTION_URL || "http://localhost:5001";
const ZERODHA_API =
  process.env.NEXT_PUBLIC_ZERODHA_EXECUTION_URL || process.env.NEXT_PUBLIC_ZERODA_EXECUTION_URL || "http://localhost:5002";

const BROKER_CONFIG: Record<BrokerType, { name: string; apiUrl: string; logo: string }> = {
  angelone: { name: "Angel One", apiUrl: ANGELONE_API, logo: "/angel_one_logo.png" },
  flattrade: { name: "Flattrade", apiUrl: FLATTRADE_API, logo: "/flattrade_logo.png" },
  zerodha: { name: "Zerodha", apiUrl: ZERODHA_API, logo: "/zeroda_icon.png" },
};

const TRADE_BROKER_ORDER: BrokerType[] = ["zerodha", "flattrade", "angelone"];

interface SessionInfo {
  clientId: string;
  funds: Record<string, number>;
}

// Reverse-map an execution URL back to a broker
function brokerFromUrl(url: string | null | undefined): BrokerType | null {
  if (!url) return null;
  const norm = url.replace(/\/+$/, "");
  for (const [broker, cfg] of Object.entries(BROKER_CONFIG)) {
    if (cfg.apiUrl.replace(/\/+$/, "") === norm) return broker as BrokerType;
  }
  return null;
}

// ── Fund row display configs per broker ────────────────────────────────────

const ANGELONE_FUND_ROWS = [
  { key: "net", label: "Net Balance", color: "text-green-600", tip: "Your total account value after all credits and debits. This is the overall net worth of your trading account." },
  { key: "availableCash", label: "Available Cash", color: "text-green-600", tip: "Cash currently available in your account that can be used for trading or withdrawal." },
  { key: "availableIntradayPayin", label: "Intraday Payin", color: "text-blue-600", tip: "Funds available for intraday (MIS) trades, including any deposits (payin) made today that have been credited to your account." },
  { key: "availableLimitMargin", label: "Limit Margin", color: "text-blue-600", tip: "Margin available for placing limit orders. This is the maximum amount you can use for pending/limit orders." },
  { key: "collateral", label: "Collateral", color: "text-muted-foreground", tip: "Value of pledged holdings (stocks/mutual funds) that can be used as margin for F&O trading." },
  { key: "m2mUnrealized", label: "M2M Unrealized", color: "text-orange-600", tip: "Mark-to-Market profit or loss on your open positions that hasn't been booked yet. Changes with every price tick." },
  { key: "m2mRealized", label: "M2M Realized", color: "text-orange-600", tip: "Mark-to-Market profit or loss that has been booked from closed positions today." },
  { key: "utilisedDebits", label: "Utilised Debits", color: "text-red-600", tip: "Total margin/funds currently blocked for your open positions and pending orders." },
  { key: "utilisedPayout", label: "Utilised Payout", color: "text-red-600", tip: "Funds that have been received via payin (deposit/transfer) into your trading account. This reflects how much money you've added." },
];

const FLATTRADE_FUND_ROWS = [
  { key: "availableMargin", label: "Available Margin", color: "text-green-600", tip: "Cash currently available for trading after deducting all margin utilization." },
  { key: "totalCredits", label: "Total Credits", color: "text-green-600", tip: "Total funds credited to your account including opening balance and deposits." },
  { key: "openingBalance", label: "Opening Balance", color: "text-blue-600", tip: "Your account balance at the start of the trading day." },
  { key: "utilization", label: "Utilization", color: "text-red-600", tip: "Total margin currently utilized for open positions and pending orders." },
  { key: "peakMargin", label: "Peak Margin", color: "text-orange-600", tip: "Highest margin utilized during the trading day." },
  { key: "unrealizedMtm", label: "Unrealized MTM", color: "text-orange-600", tip: "Mark-to-Market profit or loss on open positions that hasn't been booked yet." },
  { key: "derivativeIntradayMargin", label: "Derivative Intraday Margin", color: "text-muted-foreground", tip: "Margin blocked for intraday derivative positions." },
];

const ZERODHA_FUND_ROWS = [
  { key: "liveBalance", label: "Live Balance", color: "text-green-600", tip: "Cash currently available in your Zerodha account for trading." },
  { key: "availableCash", label: "Available Cash", color: "text-green-600", tip: "Available cash balance for trading." },
  { key: "openingBalance", label: "Opening Balance", color: "text-blue-600", tip: "Your account balance at the start of the trading day." },
  { key: "net", label: "Net Balance", color: "text-green-600", tip: "Total account value after margin and credits." },
  { key: "collateral", label: "Collateral", color: "text-muted-foreground", tip: "Value of pledged securities available for F&O trading margin." },
  { key: "utilisedDebits", label: "Utilised Debits", color: "text-red-600", tip: "Total margin blocked for open positions and pending orders." },
  { key: "utilisedSpan", label: "SPAN Margin", color: "text-red-600", tip: "SPAN margin blocked for F&O positions." },
  { key: "utilisedExposure", label: "Exposure Margin", color: "text-orange-600", tip: "Exposure margin blocked for F&O positions." },
  { key: "utilisedOptionPremium", label: "Option Premium", color: "text-orange-600", tip: "Premium paid for buying options." },
  { key: "m2mRealized", label: "M2M Realized", color: "text-orange-600", tip: "Realized profit or loss from closed trades today." },
  { key: "m2mUnrealized", label: "M2M Unrealized", color: "text-orange-600", tip: "Unrealized MTM profit or loss on active open positions." },
];

// Funds key that reads as "available margin" per broker
const AVAILABLE_MARGIN_KEY: Record<BrokerType, string> = {
  flattrade: "availableMargin",
  zerodha: "liveBalance",
  angelone: "availableCash",
};

const FUND_ROWS_MAP: Record<BrokerType, typeof ANGELONE_FUND_ROWS> = {
  angelone: ANGELONE_FUND_ROWS,
  flattrade: FLATTRADE_FUND_ROWS,
  zerodha: ZERODHA_FUND_ROWS,
};

// ── Component ──────────────────────────────────────────────────────────────

export default function BrokerLoginCard({ desktop = false }: { desktop?: boolean }) {
  const [selectedBroker, setSelectedBroker] = useState<BrokerType>("flattrade");
  // Set when the auth-redirect URL names a broker — beats the async
  // session-init selection below.
  const brokerPickedFromUrl = useRef(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [openTooltip, setOpenTooltip] = useState<string | null>(null);

  // All live broker sessions (each execution server holds its own login)
  const [sessions, setSessions] = useState<Partial<Record<BrokerType, SessionInfo>>>({});

  // Which broker currently routes orders (from /next-api/broker/active)
  const [activeBroker, setActiveBroker] = useState<BrokerType | null>(null);

  // Desktop account page header slot for the broker selector
  const [selectSlot, setSelectSlot] = useState<HTMLElement | null>(null);
  const [tradeSlot, setTradeSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (desktop) {
      setSelectSlot(document.getElementById("broker-select-slot"));
      setTradeSlot(document.getElementById("trade-broker-slot"));
    }
  }, [desktop]);

  // Angel One fields
  const [aoApiKey, setAoApiKey] = useState("");
  const [aoClientCode, setAoClientCode] = useState("");
  const [aoPassword, setAoPassword] = useState("");
  const [aoTotpSecret, setAoTotpSecret] = useState("");

  // Flattrade fields
  const [ftApiKey, setFtApiKey] = useState("");
  const [ftApiSecret, setFtApiSecret] = useState("");
  const [ftRequestCode, setFtRequestCode] = useState("");

  // Zerodha fields
  const [zdApiKey, setZdApiKey] = useState("");
  const [zdApiSecret, setZdApiSecret] = useState("");
  const [zdRequestToken, setZdRequestToken] = useState("");

  const selectedSession = sessions[selectedBroker] || null;

  // ── Fetch funds for a given broker ──
  const fetchFunds = useCallback((broker: BrokerType) => {
    const apiUrl = BROKER_CONFIG[broker].apiUrl;
    fetch(`${apiUrl}/auth/funds`)
      .then((r) => r.json())
      .then((funds) => {
        if (funds.success) {
          const fundData: Record<string, number> = {};
          for (const [k, v] of Object.entries(funds)) {
            if (typeof v === "number") fundData[k] = v;
          }
          setSessions((prev) =>
            prev[broker]
              ? { ...prev, [broker]: { ...prev[broker]!, funds: fundData } }
              : prev
          );
        }
      })
      .catch(() => {});
  }, []);

  // Refresh which broker routes orders
  const refreshActiveBroker = useCallback(() => {
    fetch("/next-api/broker/active")
      .then((r) => r.json())
      .then((data) => setActiveBroker(brokerFromUrl(data.url)))
      .catch(() => {});
  }, []);

  // Check session status on mount (check ALL brokers) + active trade broker
  useEffect(() => {
    const checkBroker = async (broker: BrokerType) => {
      try {
        const res = await fetch(
          `${BROKER_CONFIG[broker].apiUrl}/auth/status`
        );
        const data = await res.json();
        if (data.isLoggedIn) {
          return { broker, clientId: data.clientCode || data.userId || "" };
        }
      } catch {
        // server not reachable
      }
      return null;
    };

    Promise.all([checkBroker("angelone"), checkBroker("flattrade"), checkBroker("zerodha")]).then(
      (results) => {
        const found: Partial<Record<BrokerType, SessionInfo>> = {};
        for (const r of results) {
          if (r) found[r.broker] = { clientId: r.clientId, funds: {} };
        }
        setSessions(found);

        // Show the active trade broker's panel if it has a session, else first found
        fetch("/next-api/broker/active")
          .then((r) => r.json())
          .then((data) => {
            const active = brokerFromUrl(data.url);
            setActiveBroker(active);
            if (brokerPickedFromUrl.current) return;
            if (active && found[active]) {
              setSelectedBroker(active);
            } else {
              const first = Object.keys(found)[0] as BrokerType | undefined;
              if (first) setSelectedBroker(first);
            }
          })
          .catch(() => {
            if (brokerPickedFromUrl.current) return;
            const first = Object.keys(found)[0] as BrokerType | undefined;
            if (first) setSelectedBroker(first);
          });

        for (const r of results) {
          if (r) fetchFunds(r.broker);
        }
      }
    );
  }, [fetchFunds]);

  // Auto-refresh funds every 30s for the broker being viewed
  useEffect(() => {
    if (!selectedSession) return;
    const interval = setInterval(
      () => fetchFunds(selectedBroker),
      30000
    );
    return () => clearInterval(interval);
  }, [selectedBroker, selectedSession, fetchFunds]);

  // Auto-populate credentials from URL params + localStorage (Flattrade / Zerodha callback)
  const searchParams = useSearchParams();
  useEffect(() => {
    const code = searchParams.get("code");
    // Kite may append ?request_token to a redirect URL that already has a
    // query (?account?request_token=…) — fall back to a raw-search regex.
    const raw = typeof window !== "undefined" ? window.location.search : "";
    const requestToken =
      searchParams.get("request_token") ||
      searchParams.get("requestToken") ||
      raw.match(/[?&]request_?[Tt]oken=([^&?]+)/)?.[1] ||
      null;
    const brokerParam = searchParams.get("broker");

    if (brokerParam === "zerodha" || requestToken) {
      brokerPickedFromUrl.current = true;
      if (requestToken) setZdRequestToken(requestToken);
      setSelectedBroker("zerodha");

      // Restore Zerodha API key and secret from localStorage
      const savedKey = localStorage.getItem("zd_pending_apiKey");
      const savedSecret = localStorage.getItem("zd_pending_apiSecret");
      if (savedKey) setZdApiKey(savedKey);
      if (savedSecret) setZdApiSecret(savedSecret);

      // Clean up
      localStorage.removeItem("zd_pending_apiKey");
      localStorage.removeItem("zd_pending_apiSecret");
    } else if (brokerParam === "flattrade" || code) {
      brokerPickedFromUrl.current = true;
      if (code) setFtRequestCode(code);
      setSelectedBroker("flattrade");

      // Restore API key and secret from localStorage
      const savedKey = localStorage.getItem("ft_pending_apiKey");
      const savedSecret = localStorage.getItem("ft_pending_apiSecret");
      if (savedKey) setFtApiKey(savedKey);
      if (savedSecret) setFtApiSecret(savedSecret);

      // Clean up
      localStorage.removeItem("ft_pending_apiKey");
      localStorage.removeItem("ft_pending_apiSecret");
    }
  }, [searchParams]);

  // ── Connect handler ──
  const handleConnect = useCallback(async () => {
    setError("");
    const apiUrl = BROKER_CONFIG[selectedBroker].apiUrl;

    if (selectedBroker === "angelone") {
      if (
        !aoClientCode.trim() ||
        !aoPassword.trim() ||
        !aoTotpSecret.trim()
      ) {
        setError("Client Code, Password and TOTP Secret are required.");
        return;
      }
    } else if (selectedBroker === "flattrade") {
      if (!ftApiKey.trim() || !ftApiSecret.trim() || !ftRequestCode.trim()) {
        setError("API Key, API Secret and Request Code are required.");
        return;
      }
    } else if (selectedBroker === "zerodha") {
      if (!zdApiKey.trim() || !zdApiSecret.trim() || !zdRequestToken.trim()) {
        setError("API Key, API Secret and Request Token are required.");
        return;
      }
    }

    setLoading(true);
    try {
      let body: Record<string, unknown>;
      if (selectedBroker === "angelone") {
        body = {
          apiKey: aoApiKey.trim() || undefined,
          clientCode: aoClientCode.trim(),
          password: aoPassword.trim(),
          totpSecret: aoTotpSecret.trim(),
        };
      } else if (selectedBroker === "flattrade") {
        body = {
          apiKey: ftApiKey.trim(),
          apiSecret: ftApiSecret.trim(),
          requestCode: ftRequestCode.trim(),
        };
      } else {
        body = {
          apiKey: zdApiKey.trim(),
          apiSecret: zdApiSecret.trim(),
          requestToken: zdRequestToken.trim(),
        };
      }

      const res = await fetch(`${apiUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setError(data.message || "Login failed");
        setLoading(false);
        return;
      }

      // Extract numeric fund values generically
      const fundData: Record<string, number> = {};
      const fundsObj = data.funds || {};
      for (const [k, v] of Object.entries(fundsObj)) {
        if (typeof v === "number") fundData[k] = v;
      }

      const clientId =
        selectedBroker === "angelone"
          ? data.clientCode || aoClientCode.trim()
          : data.userId || "";

      setSessions((prev) => ({
        ...prev,
        [selectedBroker]: { clientId, funds: fundData },
      }));

      // Newest login becomes the trade broker (existing behavior)
      fetch("/next-api/broker/active", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: apiUrl }),
      }).catch(() => {});
      setActiveBroker(selectedBroker);
    } catch {
      const port =
        selectedBroker === "angelone"
          ? "5000"
          : selectedBroker === "flattrade"
          ? "5001"
          : "5002";
      setError(
        `Cannot reach trade server. Is it running on port ${port}?`
      );
    } finally {
      setLoading(false);
    }
  }, [
    selectedBroker,
    aoApiKey,
    aoClientCode,
    aoPassword,
    aoTotpSecret,
    ftApiKey,
    ftApiSecret,
    ftRequestCode,
    zdApiKey,
    zdApiSecret,
    zdRequestToken,
  ]);

  // ── Set trade broker (radio) — routes orders without touching sessions ──
  const handleSetActiveBroker = useCallback((broker: BrokerType) => {
    fetch("/next-api/broker/active", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: BROKER_CONFIG[broker].apiUrl }),
    }).catch(() => {});
    setActiveBroker(broker);
  }, []);

  // ── Disconnect handler — logs out ONLY the selected broker ──
  const handleDisconnect = useCallback(async () => {
    const broker = selectedBroker;
    if (!window.confirm(`Disconnect ${BROKER_CONFIG[broker].name}?`)) return;
    const apiUrl = BROKER_CONFIG[broker].apiUrl;
    try {
      await fetch(`${apiUrl}/auth/logout`, { method: "POST" });
    } catch {
      // server unreachable — still clear local state
    }

    setSessions((prev) => {
      const next = { ...prev };
      delete next[broker];
      return next;
    });

    // If this broker was routing orders, reset trade engine to default
    if (activeBroker === broker) {
      fetch("/next-api/broker/active", { method: "DELETE" })
        .then(() => refreshActiveBroker())
        .catch(() => setActiveBroker(null));
    }

    // Clear only this broker's credential fields
    if (broker === "angelone") {
      setAoApiKey("");
      setAoClientCode("");
      setAoPassword("");
      setAoTotpSecret("");
    } else if (broker === "flattrade") {
      setFtApiKey("");
      setFtApiSecret("");
      setFtRequestCode("");
    } else {
      setZdApiKey("");
      setZdApiSecret("");
      setZdRequestToken("");
    }
    setError("");
  }, [selectedBroker, activeBroker, refreshActiveBroker]);

  const formatCurrency = (val: number) =>
    "₹" +
    val.toLocaleString("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  // ── Broker dropdown — ALWAYS visible ──
  const brokerSelect = (
    <span className="flex items-center gap-2">
      {desktop && <span className="text-sm font-semibold">Connect</span>}
      <select
      value={selectedBroker}
      onChange={(e) => {
        setSelectedBroker(e.target.value as BrokerType);
        setError("");
      }}
      disabled={loading}
      className="text-sm border rounded-md px-2 py-1.5 bg-background text-foreground cursor-pointer focus:outline-none focus:ring-2 focus:ring-ring"
    >
      <option value="angelone">Angel One</option>
      <option value="flattrade">Flattrade</option>
      <option value="zerodha">Zerodha</option>
      </select>
    </span>
  );

  const selectElement = desktop
    ? (selectSlot ? createPortal(brokerSelect, selectSlot) : null)
    : brokerSelect;

  // ── Funds panel for a broker ──
  const fundsContentFor = (broker: BrokerType) => {
    const session = sessions[broker];
    const fundRows = FUND_ROWS_MAP[broker];

    return (
      <div className="space-y-1">
        {fundRows.map((row, i, arr) => (
          <div
            key={row.key}
            className={`flex justify-between items-center py-1.5 ${i < arr.length - 1 ? "border-b" : ""}`}
          >
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-medium">{row.label}</span>
              <div className="relative">
                <button
                  type="button"
                  className="flex h-4 w-4 items-center justify-center rounded-full text-gray-400 hover:text-gray-600"
                  onClick={() =>
                    setOpenTooltip(
                      openTooltip === row.key ? null : row.key
                    )
                  }
                >
                  <HelpCircle className="h-3 w-3" />
                </button>
                {openTooltip === row.key && (
                  <div
                    className="absolute left-0 bottom-6 w-56 rounded-md p-2 text-white shadow-lg"
                    style={{
                      zIndex: 9,
                      background: "rgba(0, 0, 0, 0.85)",
                      fontSize: "11px",
                      lineHeight: "16px",
                    }}
                  >
                    {row.tip}
                  </div>
                )}
              </div>
            </div>
            <span className={`text-sm font-bold ${row.color}`}>
              {formatCurrency(session?.funds[row.key] ?? 0)}
            </span>
          </div>
        ))}
      </div>
    );
  };

  // ── Choose Broker For Trade — radio group, enabled only when logged in ──
  const tradeBrokerRadios = (
    <>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        {TRADE_BROKER_ORDER.map((broker) => {
          const hasSession = !!sessions[broker];
          return (
            <label
              key={broker}
              className={`flex items-center gap-2 text-sm ${
                hasSession ? "cursor-pointer" : "opacity-50 cursor-not-allowed"
              }`}
            >
              <input
                type="radio"
                name="trade-broker"
                checked={activeBroker === broker}
                disabled={!hasSession}
                onChange={() => handleSetActiveBroker(broker)}
                className="accent-green-600"
              />
              <span className="font-medium">{BROKER_CONFIG[broker].name}</span>
            </label>
          );
        })}
      </div>
      {activeBroker && !sessions[activeBroker] && (
        <p className="text-xs text-muted-foreground">
          Orders → {BROKER_CONFIG[activeBroker].name} (not connected)
        </p>
      )}
    </>
  );

  const desktopTradeBrokerRadios = (
    <>
      <div className="flex flex-wrap items-center gap-4">
        {TRADE_BROKER_ORDER.map((broker) => {
          const hasSession = !!sessions[broker];
          const isSelected = activeBroker === broker;
          return (
            <label
              key={broker}
              className={`flex items-center gap-3.5 px-5 py-3 rounded-xl border transition-all select-none ${
                hasSession ? "cursor-pointer" : "opacity-40 cursor-not-allowed"
              } ${
                isSelected
                  ? "bg-green-500/10 border-green-500/50 shadow-sm"
                  : "bg-background/40 border-black/10 hover:border-black/25"
              }`}
            >
              <input
                type="radio"
                name="trade-broker-desktop"
                checked={isSelected}
                disabled={!hasSession}
                onChange={() => handleSetActiveBroker(broker)}
                className="w-5 h-5 accent-green-600 cursor-pointer"
              />
              <span className={`text-base font-bold tracking-wide ${isSelected ? "text-green-600 dark:text-green-400" : ""}`}>
                {BROKER_CONFIG[broker].name}
              </span>
              {hasSession && (
                <span className="w-2.5 h-2.5 rounded-full bg-green-500" title="Connected" />
              )}
            </label>
          );
        })}
        {activeBroker && sessions[activeBroker] && (() => {
          const margin = sessions[activeBroker].funds[AVAILABLE_MARGIN_KEY[activeBroker]] ?? 0;
          const color = margin < 0 ? "text-red-600 dark:text-red-400" : margin > 0 ? "text-green-600 dark:text-green-400" : "text-foreground";
          return (
            <span className="ml-[10px] flex items-center gap-2.5 text-lg">
              <span className="h-7 w-px" style={{ background: "var(--theme-popup-field-border)" }} />
              <img src={BROKER_CONFIG[activeBroker].logo} alt={BROKER_CONFIG[activeBroker].name} className="h-10 w-10 object-contain rounded-lg p-1 bg-white border border-black/10 shrink-0" />
              <span className="text-muted-foreground">Available Margin: </span>
              <span className={`font-bold ${color}`}>{formatCurrency(margin)}</span>
            </span>
          );
        })()}
      </div>
      {activeBroker && !sessions[activeBroker] && (
        <p className="text-xs text-muted-foreground mt-2">
          Orders → {BROKER_CONFIG[activeBroker].name} (not connected)
        </p>
      )}
    </>
  );

  const mobileTradeBrokerCard = (
    <Card className="w-full">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base font-semibold">
          <ArrowLeftRight className="w-5 h-5" />
          Choose Broker For Trade
        </CardTitle>
      </CardHeader>
      <CardContent className="pt-0">
        {tradeBrokerRadios}
      </CardContent>
    </Card>
  );

  const tradeBrokerBanner = (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <ArrowLeftRight size={24} style={{ color: "var(--theme-popup-border)" }} />
        <h2 className="text-xl font-bold">Choose Broker For Trade</h2>
      </div>
      <div
        className="p-4 rounded-xl border"
        style={{ background: "var(--theme-popup-field-bg)", borderColor: "var(--theme-popup-field-border)" }}
      >
        {desktopTradeBrokerRadios}
      </div>
    </div>
  );

  const tradeBrokerElement = desktop
    ? (tradeSlot ? createPortal(tradeBrokerBanner, tradeSlot) : null)
    : mobileTradeBrokerCard;

  // ── Login form for the selected broker ──
  const loginForm = (
    <>
      {selectedBroker === "angelone" ? (
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              API Key
            </label>
            <Input
              type="password"
              placeholder="SmartAPI key (optional if set in .env)"
              value={aoApiKey}
              onChange={(e) => setAoApiKey(e.target.value)}
              disabled={loading}
              autoComplete="new-password"
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Client Code
            </label>
            <Input
              placeholder="e.g. S1234567"
              value={aoClientCode}
              onChange={(e) => setAoClientCode(e.target.value)}
              disabled={loading}
              autoComplete="off"
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Password
            </label>
            <Input
              type="password"
              placeholder="Enter password"
              value={aoPassword}
              onChange={(e) => setAoPassword(e.target.value)}
              disabled={loading}
              autoComplete="new-password"
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              TOTP Secret
            </label>
            <Input
              type="password"
              placeholder="Enter TOTP secret"
              value={aoTotpSecret}
              onChange={(e) => setAoTotpSecret(e.target.value)}
              disabled={loading}
              autoComplete="new-password"
            />
          </div>
        </div>
      ) : selectedBroker === "flattrade" ? (
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              API Key
            </label>
            <Input
              type="password"
              placeholder="Flattrade API key"
              value={ftApiKey}
              onChange={(e) => setFtApiKey(e.target.value)}
              disabled={loading}
              autoComplete="new-password"
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              API Secret
            </label>
            <Input
              type="password"
              placeholder="Flattrade API secret"
              value={ftApiSecret}
              onChange={(e) => setFtApiSecret(e.target.value)}
              disabled={loading}
              autoComplete="new-password"
            />
          </div>

          <Button
            type="button"
            className={`w-full h-9 ${
              ftApiKey.trim() && ftApiSecret.trim()
                ? "bg-green-600 hover:bg-green-700 text-white"
                : "bg-gray-300 text-gray-500 cursor-not-allowed"
            }`}
            disabled={!ftApiKey.trim() || !ftApiSecret.trim()}
            onClick={() => {
              // Save credentials to localStorage before redirect
              localStorage.setItem("ft_pending_apiKey", ftApiKey.trim());
              localStorage.setItem("ft_pending_apiSecret", ftApiSecret.trim());

              // Open Flattrade auth
              window.open(
                `https://auth.flattrade.in/?app_key=${ftApiKey.trim()}`,
                "_blank"
              );
            }}
          >
            Generate Code
          </Button>

          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Request Code
            </label>
            <Input
              placeholder="Code from Flattrade auth redirect URL"
              value={ftRequestCode}
              onChange={(e) => {
                let val = e.target.value;
                // Auto-extract code from pasted redirect URL
                // e.g. http://localhost:3000/callback?code=abc-123&client=FT050489
                try {
                  if (val.includes("code=")) {
                    const url = new URL(val);
                    const code = url.searchParams.get("code");
                    if (code) val = code;
                  }
                } catch {
                  // not a valid URL, use raw value
                }
                setFtRequestCode(val);
              }}
              disabled={loading}
            />
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              API Key
            </label>
            <Input
              type="password"
              placeholder="Zerodha Kite API key"
              value={zdApiKey}
              onChange={(e) => setZdApiKey(e.target.value)}
              disabled={loading}
              autoComplete="new-password"
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              API Secret
            </label>
            <Input
              type="password"
              placeholder="Zerodha Kite API secret"
              value={zdApiSecret}
              onChange={(e) => setZdApiSecret(e.target.value)}
              disabled={loading}
              autoComplete="new-password"
            />
          </div>

          <Button
            type="button"
            className={`w-full h-9 ${
              zdApiKey.trim() && zdApiSecret.trim()
                ? "bg-green-600 hover:bg-green-700 text-white"
                : "bg-gray-300 text-gray-500 cursor-not-allowed"
            }`}
            disabled={!zdApiKey.trim() || !zdApiSecret.trim()}
            onClick={() => {
              // Save credentials to localStorage before redirect
              localStorage.setItem("zd_pending_apiKey", zdApiKey.trim());
              localStorage.setItem("zd_pending_apiSecret", zdApiSecret.trim());

              // Open Zerodha Kite Connect auth login
              window.open(
                `https://kite.zerodha.com/connect/login?v=3&api_key=${zdApiKey.trim()}`,
                "_blank"
              );
            }}
          >
            Login with Kite
          </Button>

          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">
              Request Token
            </label>
            <Input
              placeholder="Token from Zerodha redirect URL"
              value={zdRequestToken}
              onChange={(e) => {
                let val = e.target.value;
                // Auto-extract request_token from pasted redirect URL
                // e.g. http://localhost:3000/callback?action=login&status=success&request_token=abc123
                try {
                  if (val.includes("request_token=") || val.includes("requestToken=")) {
                    const url = new URL(val);
                    const token = url.searchParams.get("request_token") || url.searchParams.get("requestToken");
                    if (token) val = token;
                  }
                } catch {
                  // not a valid URL, use raw value
                }
                setZdRequestToken(val);
              }}
              disabled={loading}
            />
          </div>
        </div>
      )}

      <Button
        className="w-full"
        size="lg"
        onClick={handleConnect}
        disabled={loading}
      >
        {loading ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin mr-1" />
            Connecting…
          </>
        ) : (
          "Connect"
        )}
      </Button>

      {error && (
        <p className="text-xs text-destructive text-center">{error}</p>
      )}
    </>
  );

  // ── Desktop layout — connected broker selected ──
  if (desktop && selectedSession) {
    const labelStyle = { color: "var(--theme-popup-label)", fontSize: "10px", fontWeight: "bold", textTransform: "uppercase" as const, letterSpacing: "0.5px" };
    const sectionCardStyle = { background: "var(--theme-popup-field-bg)", borderColor: "var(--theme-popup-field-border)" };

    return (
      <div className="space-y-6">
        <section>
          <div className="mb-4" style={labelStyle}>User Profile</div>
          <div className="p-4 rounded-xl border space-y-4" style={sectionCardStyle}>
            <div className="flex items-center justify-between">
              <div className="flex flex-col">
                <span className="text-xs font-bold opacity-60 uppercase" style={{ fontSize: "10px" }}>Connection Status</span>
                <Badge variant="success" className="font-black mt-1">CONNECTED</Badge>
              </div>
              <Button
                variant="destructive"
                size="sm"
                className="font-black"
                onClick={handleDisconnect}
              >
                DISCONNECT
              </Button>
            </div>

            <div className="pt-2 border-t border-black/5 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <img
                  src={BROKER_CONFIG[selectedBroker].logo}
                  alt={BROKER_CONFIG[selectedBroker].name}
                  className="w-10 h-10 object-contain rounded-lg p-1 bg-white border border-black/10 shrink-0"
                />
                <div>
                  <div className="text-xs font-bold opacity-60 uppercase mb-1" style={{ fontSize: "10px" }}>Active Broker</div>
                  <div className="text-lg font-black tracking-wider">{BROKER_CONFIG[selectedBroker].name}</div>
                </div>
              </div>
              {selectElement}
            </div>

            <div className="pt-2 border-t border-black/5">
              <div className="text-xs font-bold opacity-60 uppercase mb-1" style={{ fontSize: "10px" }}>
                {selectedBroker === "angelone" ? "Client Code" : "User ID"}
              </div>
              <div className="text-lg font-black tracking-wider">{selectedSession.clientId}</div>
            </div>

            {selectedBroker === "zerodha" && (
              <div className="text-xs opacity-60" style={{ fontSize: "10px" }}>
                Disconnecting Zerodha also stops the Kite data feed
              </div>
            )}
          </div>
        </section>

        <section>
          <div className="mb-4" style={labelStyle}>Financial Summary</div>
          <div className="p-4 rounded-xl border" style={sectionCardStyle}>
            {fundsContentFor(selectedBroker)}
          </div>
        </section>

        {tradeBrokerElement}
      </div>
    );
  }

  // ── Shared Card layout — mobile always, desktop when selected broker not logged in ──
  return (
    <div className="space-y-4 w-full">
      {tradeBrokerElement}

      <Card className="w-full">
        <CardHeader>
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <img
                src={BROKER_CONFIG[selectedBroker].logo}
                alt={BROKER_CONFIG[selectedBroker].name}
                className="w-14 h-14 object-contain rounded-xl p-1.5 bg-white border border-black/10 shadow-sm shrink-0"
              />
              <div className="flex flex-col justify-center">
                <CardTitle className="text-xl font-bold leading-tight">
                  {BROKER_CONFIG[selectedBroker].name}
                </CardTitle>
                <span className="text-xs text-muted-foreground mt-0.5">
                  Trading Account
                </span>
                <div className="flex items-center gap-2 mt-1">
                  <span className="text-xs text-muted-foreground font-medium">Status:</span>
                  {selectedSession ? (
                    <Badge variant="success" className="font-semibold text-xs py-0">
                      Connected
                    </Badge>
                  ) : (
                    <Badge variant="destructive" className="font-semibold text-xs py-0">
                      Disconnected
                    </Badge>
                  )}
                </div>
              </div>
            </div>

            {selectElement}
          </div>

          {selectedSession && (
            <div className="flex items-center gap-3 mt-2">
              <span className="text-sm font-bold">
                {selectedBroker === "angelone" ? "Client Code" : "User ID"}
                : {selectedSession.clientId}
              </span>
              <Button
                variant="destructive"
                size="sm"
                onClick={handleDisconnect}
              >
                DISCONNECT
              </Button>
            </div>
          )}

          {selectedSession && selectedBroker === "zerodha" && (
            <span className="text-xs text-muted-foreground">
              Disconnecting Zerodha also stops the Kite data feed
            </span>
          )}
        </CardHeader>

        <CardContent className="space-y-4">
          {selectedSession ? fundsContentFor(selectedBroker) : loginForm}
        </CardContent>
      </Card>
    </div>
  );
}
