//+------------------------------------------------------------------+
//|                                              FTMO_Dual4H_v3.mq5  |
//|              v3.0 Verified Dual 4H Long-Only EA (US100 + XAUUSD) |
//|   https://github.com/chienchihliu0508-design/tw-futures-alert-bot|
//+------------------------------------------------------------------+
#property copyright "Personal Trading System v3.0 (Verified 10Y 5/5 PASS)"
#property link      "https://github.com/chienchihliu0508-design/tw-futures-alert-bot"
#property version   "3.00"
#property description "Verified 10Y Overseas Dual 4H Long-Only EA for US100.cash & XAUUSD"
#property description "Default: 2A-Breakout (Causal D1 MA60 + H4 20K High + 2xATR SL + 3xATR Chandelier)"
#property description "FTMO Guardrails: Fixed 0.50% Risk, -2.5% Daily Breaker, Friday Pre-Close Lock"

#include <Trade\Trade.mqh>

//+------------------------------------------------------------------+
//| Enumerations                                                     |
//+------------------------------------------------------------------+
enum ENUM_V3_MODEL
{
   MODEL_2A_BREAKOUT_3ATR = 0, // 2A-Breakout (3.0ATR Chandelier) [Primary Default]
   MODEL_2B_PURE_MA60     = 1  // 2B-Pure H4 MA60 (3% Stop Cap)   [Secondary]
};

enum ENUM_RISK_BASE
{
   RISK_BASE_MIN_EQ_BAL    = 0, // Min(Balance, Equity) [Safest / Dynamic]
   RISK_BASE_FIXED_INITIAL = 1  // Fixed Initial Balance (Prop Challenge Fixed USD)
};

//+------------------------------------------------------------------+
//| Input Parameters                                                 |
//+------------------------------------------------------------------+
input group "=== 1. Strategy Model (10Y 5/5 PASS Verified) ==="
input ENUM_V3_MODEL  InpModel                = MODEL_2A_BREAKOUT_3ATR; // Active Model (1 Model Per Account!)
input int            InpDailyMaPeriod        = 60;                     // [2A] Causal Daily MA Period (Completed D1)
input int            InpBreakoutLookback     = 20;                     // [2A] H4 Donchian High/Low Lookback Bars
input int            InpH4MaPeriod           = 60;                     // [2B] H4 MA60 Period
input int            InpAtrPeriod            = 14;                     // H4 Wilder ATR Period
input double         InpInitialStopAtrMult   = 2.0;                    // Initial Hard SL (x ATR14)
input double         InpChandelierAtrMult    = 3.0;                    // [2A] Chandelier Trailing SL (x ATR14)
input double         InpModel2BMaxStopPct    = 3.0;                    // [2B] Hard SL Max % Cap
input bool           InpSkipInitialMidTrend  = true;                   // Skip 1st Live Bar if Already Mid-Trend

input group "=== 2. Position Sizing & Risk Budget ==="
input double         InpRiskPct              = 0.50;                   // Risk Per Trade % (2A: 0.50%, 2B: 0.35%)
input ENUM_RISK_BASE InpRiskBase             = RISK_BASE_MIN_EQ_BAL;   // Risk Sizing Base
input double         InpInitialAccountBal    = 100000.0;               // Initial Account Balance (USD)
input double         InpMaxNotionalLeverage  = 2.0;                    // Hard Max Notional Leverage Per Symbol

input group "=== 3. FTMO Compliance & Safety Guardrails ==="
input double         InpMaxDailyLossBlockPct = 2.50;                   // Daily DD Circuit Breaker % (FTMO = 5%)
input double         InpMaxTotalLossBlockPct = 7.00;                   // Total DD Circuit Breaker % (FTMO = 10%)
input bool           InpBlockFridayPreClose  = true;                   // Block New Entries Before Friday Close
input int            InpFridayBlockHour      = 21;                     // Friday Block Hour (Server Time, ~2h pre-close)
input int            InpFridayBlockMinute    = 45;                     // Friday Block Minute (Server Time)
input double         InpMaxSpreadPctOfAtr    = 15.0;                   // Max Allowed Spread (% of H4 ATR14)
input int            InpMinTrailStepPoints   = 50;                     // Min SL Step (Points) to Avoid Server Spam

input group "=== 4. Execution & HUD ==="
input ulong          InpMagicNumber          = 30202601;               // Magic Number (Distinct Per Model/Strategy)
input int            InpSlippagePoints       = 50;                     // Max Deviation (MT5 Points)
input string         InpOrderComment         = "v3_Dual4H";            // Order Comment Tag
input bool           InpShowChartHUD         = true;                   // Display Live Status Panel on Chart

//+------------------------------------------------------------------+
//| Global State                                                     |
//+------------------------------------------------------------------+
CTrade   g_trade;
int      g_handleD1MA60         = INVALID_HANDLE;
int      g_handleH4ATR          = INVALID_HANDLE;
int      g_handleH4MA60         = INVALID_HANDLE;
datetime g_lastProcessedH4Bar   = 0;
bool     g_firstLiveEvalPending = false;
int      g_trackedDayKey        = -1;
double   g_dayStartEquity       = 0.0;
string   g_lastActionNote       = "Initialized - waiting for next H4 bar close";

//+------------------------------------------------------------------+
//| Helper: Resolve Broker Supported Filling Mode                    |
//+------------------------------------------------------------------+
ENUM_ORDER_TYPE_FILLING ResolveFillingMode(const string sym)
{
   uint filling = (uint)SymbolInfoInteger(sym, SYMBOL_FILLING_MODE);
   if((filling & SYMBOL_FILLING_FOK) == SYMBOL_FILLING_FOK)
      return ORDER_FILLING_FOK;
   if((filling & SYMBOL_FILLING_IOC) == SYMBOL_FILLING_IOC)
      return ORDER_FILLING_IOC;
   return ORDER_FILLING_RETURN;
}

//+------------------------------------------------------------------+
//| Helper: Persist / Restore Server-Midnight Daily Start Equity     |
//+------------------------------------------------------------------+
string BuildDailyGvKey(const string suffix)
{
   return StringFormat("V3D4H_%I64d_%I64u_%s",
                       AccountInfoInteger(ACCOUNT_LOGIN),
                       InpMagicNumber,
                       suffix);
}

void SyncDailyEquityAnchor()
{
   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   int dayKey = dt.year * 10000 + dt.mon * 100 + dt.day;
   bool isTester = (bool)MQLInfoInteger(MQL_TESTER);

   if(g_trackedDayKey == -1)
   {
      if(!isTester)
      {
         string keyDay = BuildDailyGvKey("DAY");
         string keyEq  = BuildDailyGvKey("EQ");
         if(GlobalVariableCheck(keyDay) && GlobalVariableCheck(keyEq))
         {
            int savedDay = (int)GlobalVariableGet(keyDay);
            double savedEq = GlobalVariableGet(keyEq);
            if(savedDay == dayKey && savedEq > 0.0)
            {
               g_trackedDayKey  = savedDay;
               g_dayStartEquity = savedEq;
               return;
            }
         }
      }
      g_trackedDayKey  = dayKey;
      g_dayStartEquity = MathMax(AccountInfoDouble(ACCOUNT_BALANCE), AccountInfoDouble(ACCOUNT_EQUITY));
      if(!isTester)
      {
         GlobalVariableSet(BuildDailyGvKey("DAY"), (double)g_trackedDayKey);
         GlobalVariableSet(BuildDailyGvKey("EQ"), g_dayStartEquity);
      }
      return;
   }

   if(dayKey != g_trackedDayKey)
   {
      g_trackedDayKey  = dayKey;
      g_dayStartEquity = MathMax(AccountInfoDouble(ACCOUNT_BALANCE), AccountInfoDouble(ACCOUNT_EQUITY));
      if(!isTester)
      {
         GlobalVariableSet(BuildDailyGvKey("DAY"), (double)g_trackedDayKey);
         GlobalVariableSet(BuildDailyGvKey("EQ"), g_dayStartEquity);
      }
   }
}

double GetDailyDrawdownPct()
{
   SyncDailyEquityAnchor();
   if(g_dayStartEquity <= 0.0)
      return 0.0;
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   double dd = ((g_dayStartEquity - eq) / g_dayStartEquity) * 100.0;
   return (dd > 0.0) ? dd : 0.0;
}

double GetTotalDrawdownPct()
{
   double baseBal = (InpInitialAccountBal > 0.0) ? InpInitialAccountBal : AccountInfoDouble(ACCOUNT_BALANCE);
   if(baseBal <= 0.0)
      return 0.0;
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   double dd = ((baseBal - eq) / baseBal) * 100.0;
   return (dd > 0.0) ? dd : 0.0;
}

bool IsFridayPreCloseBlocked()
{
   if(!InpBlockFridayPreClose)
      return false;
   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   if(dt.day_of_week == 6 || dt.day_of_week == 0)
      return true;
   if(dt.day_of_week == 5)
   {
      int nowMin   = dt.hour * 60 + dt.min;
      int blockMin = InpFridayBlockHour * 60 + InpFridayBlockMinute;
      if(nowMin >= blockMin)
         return true;
   }
   return false;
}

//+------------------------------------------------------------------+
//| Helper: Normalize Volume by Broker Volume Step (Strict Floor)    |
//+------------------------------------------------------------------+
int GetVolumeDigits(const double step)
{
   if(step >= 1.0)     return 0;
   if(step >= 0.1)     return 1;
   if(step >= 0.01)    return 2;
   if(step >= 0.001)   return 3;
   return 4;
}

double CalculateSafeLotSize(const double entryPrice, const double stopDist, double &outRiskBudget, double &outActualRisk)
{
   outRiskBudget = 0.0;
   outActualRisk = 0.0;

   if(entryPrice <= 0.0 || stopDist <= 0.0 || InpRiskPct <= 0.0)
      return 0.0;

   double tickSize = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   double tickVal  = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE_LOSS);
   if(tickVal <= 0.0)
      tickVal = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE);

   double volMin  = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double volMax  = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   double volStep = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);

   if(tickSize <= 0.0 || tickVal <= 0.0 || volStep <= 0.0 || volMin <= 0.0)
      return 0.0;

   double riskBase = (InpRiskBase == RISK_BASE_FIXED_INITIAL && InpInitialAccountBal > 0.0)
                     ? InpInitialAccountBal
                     : MathMin(AccountInfoDouble(ACCOUNT_BALANCE), AccountInfoDouble(ACCOUNT_EQUITY));

   if(riskBase <= 0.0)
      return 0.0;

   outRiskBudget = riskBase * (InpRiskPct / 100.0);
   double riskPerLot = (stopDist / tickSize) * tickVal;
   if(riskPerLot <= 0.0)
      return 0.0;

   double rawLots = outRiskBudget / riskPerLot;

   // Apply hard notional leverage cap per symbol (prevents oversizing on abnormally low ATR)
   double contractSize = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_CONTRACT_SIZE);
   if(InpMaxNotionalLeverage > 0.0 && contractSize > 0.0)
   {
      double notionalPerLot = entryPrice * contractSize;
      if(notionalPerLot > 0.0)
      {
         double maxLevLots = (riskBase * InpMaxNotionalLeverage) / notionalPerLot;
         if(rawLots > maxLevLots)
            rawLots = maxLevLots;
      }
   }

   // Always FLOOR to volume step so actual risk NEVER exceeds InpRiskPct
   double flooredLots = MathFloor(rawLots / volStep) * volStep;
   flooredLots = NormalizeDouble(flooredLots, GetVolumeDigits(volStep));

   if(flooredLots > volMax)
      flooredLots = volMax;

   if(flooredLots < volMin)
      return 0.0;

   outActualRisk = flooredLots * riskPerLot;
   return flooredLots;
}

//+------------------------------------------------------------------+
//| Helper: Find Single Open Long Position for Symbol & Magic        |
//+------------------------------------------------------------------+
bool FindOurOpenLongPosition(ulong &outTicket, double &outOpenPrice, double &outSL,
                             datetime &outOpenTime, double &outVolume, double &outProfit)
{
   outTicket    = 0;
   outOpenPrice = 0.0;
   outSL        = 0.0;
   outOpenTime  = 0;
   outVolume    = 0.0;
   outProfit    = 0.0;

   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0)
         continue;
      if(!PositionSelectByTicket(ticket))
         continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol)
         continue;
      if((ulong)PositionGetInteger(POSITION_MAGIC) != InpMagicNumber)
         continue;
      if((ENUM_POSITION_TYPE)PositionGetInteger(POSITION_TYPE) != POSITION_TYPE_BUY)
         continue;

      outTicket    = ticket;
      outOpenPrice = PositionGetDouble(POSITION_PRICE_OPEN);
      outSL        = PositionGetDouble(POSITION_SL);
      outOpenTime  = (datetime)PositionGetInteger(POSITION_TIME);
      outVolume    = PositionGetDouble(POSITION_VOLUME);
      outProfit    = PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP);
      return true;
   }
   return false;
}

//+------------------------------------------------------------------+
//| Helper: Stateless Highest High Across Completed H4 Bars Since In |
//+------------------------------------------------------------------+
double GetHighestHighSinceEntry(const datetime posOpenTime, const double posOpenPrice)
{
   double highest = posOpenPrice;
   MqlRates hist[];
   ArraySetAsSeries(hist, true);
   int copied = CopyRates(_Symbol, PERIOD_H4, 1, 500, hist);
   int h4Sec  = PeriodSeconds(PERIOD_H4);

   for(int i = 0; i < copied; i++)
   {
      // Include every completed H4 bar whose close time is strictly after posOpenTime
      if(hist[i].time + h4Sec <= posOpenTime)
         break;
      if(hist[i].high > highest)
         highest = hist[i].high;
   }
   return highest;
}

//+------------------------------------------------------------------+
//| Helper: Read Strictly Causal Indicators on Completed Bars        |
//+------------------------------------------------------------------+
bool LoadMarketSnapshot(double &d1Close1, double &d1Ma60_1,
                        double &h4Close1, double &h4Close2,
                        double &h4Atr1, double &h4Ma60_1, double &h4Ma60_2,
                        double &prev20High1, double &prev20Low1,
                        double &prev20High2)
{
   // 1. Strictly completed Daily bar (shift = 1, never today's forming D1 bar)
   MqlRates d1Rates[];
   ArraySetAsSeries(d1Rates, true);
   if(CopyRates(_Symbol, PERIOD_D1, 1, 1, d1Rates) != 1)
      return false;

   double d1MaBuf[];
   ArraySetAsSeries(d1MaBuf, true);
   if(CopyBuffer(g_handleD1MA60, 0, 1, 1, d1MaBuf) != 1)
      return false;

   d1Close1 = d1Rates[0].close;
   d1Ma60_1 = d1MaBuf[0];

   // 2. Strictly completed H4 bars: need bars [1 .. Lookback + 2]
   int needH4 = MathMax(InpBreakoutLookback + 3, 5);
   MqlRates h4Rates[];
   ArraySetAsSeries(h4Rates, true);
   if(CopyRates(_Symbol, PERIOD_H4, 1, needH4, h4Rates) < needH4)
      return false;

   double atrBuf[];
   ArraySetAsSeries(atrBuf, true);
   if(CopyBuffer(g_handleH4ATR, 0, 1, 2, atrBuf) != 2)
      return false;

   double h4MaBuf[];
   ArraySetAsSeries(h4MaBuf, true);
   if(CopyBuffer(g_handleH4MA60, 0, 1, 2, h4MaBuf) != 2)
      return false;

   // h4Rates[0] = completed bar shift 1; h4Rates[1] = completed bar shift 2
   h4Close1 = h4Rates[0].close;
   h4Close2 = h4Rates[1].close;
   h4Atr1   = atrBuf[0];
   h4Ma60_1 = h4MaBuf[0];
   h4Ma60_2 = h4MaBuf[1];

   // Previous N completed H4 bars strictly BEFORE shift 1 => indices [1 .. Lookback] in h4Rates
   prev20High1 = -DBL_MAX;
   prev20Low1  = DBL_MAX;
   for(int i = 1; i <= InpBreakoutLookback; i++)
   {
      if(h4Rates[i].high > prev20High1) prev20High1 = h4Rates[i].high;
      if(h4Rates[i].low  < prev20Low1)  prev20Low1  = h4Rates[i].low;
   }

   // Previous N completed H4 bars strictly BEFORE shift 2 => indices [2 .. Lookback + 1] in h4Rates
   prev20High2 = -DBL_MAX;
   for(int i = 2; i <= InpBreakoutLookback + 1; i++)
   {
      if(h4Rates[i].high > prev20High2) prev20High2 = h4Rates[i].high;
   }

   if(d1Ma60_1 <= 0.0 || h4Atr1 <= 0.0 || h4Ma60_1 <= 0.0)
      return false;

   return true;
}

//+------------------------------------------------------------------+
//| Helper: Update On-Chart HUD                                      |
//+------------------------------------------------------------------+
void RenderHUD()
{
   if(!InpShowChartHUD || (bool)MQLInfoInteger(MQL_OPTIMIZATION))
      return;

   double d1Close1 = 0, d1Ma60_1 = 0, h4Close1 = 0, h4Close2 = 0;
   double h4Atr1 = 0, h4Ma60_1 = 0, h4Ma60_2 = 0;
   double prev20High1 = 0, prev20Low1 = 0, prev20High2 = 0;
   bool ok = LoadMarketSnapshot(d1Close1, d1Ma60_1, h4Close1, h4Close2,
                                h4Atr1, h4Ma60_1, h4Ma60_2,
                                prev20High1, prev20Low1, prev20High2);

   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double spread = ask - bid;

   ulong ticket = 0;
   double openPrice = 0, curSL = 0, vol = 0, pnl = 0;
   datetime openTime = 0;
   bool hasPos = FindOurOpenLongPosition(ticket, openPrice, curSL, openTime, vol, pnl);

   double dailyDD = GetDailyDrawdownPct();
   double totalDD = GetTotalDrawdownPct();
   bool friLocked = IsFridayPreCloseBlocked();
   bool algoOn    = (bool)TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) && (bool)MQLInfoInteger(MQL_TRADE_ALLOWED);

   string modelLabel = (InpModel == MODEL_2A_BREAKOUT_3ATR)
                       ? "2A-Breakout (3.0ATR Chandelier)"
                       : "2B-Pure H4 MA60 (3% Cap)";

   string lines = "";
   lines += "==============================================\n";
   lines += StringFormat("  v3.0 Dual 4H EA | %s | Magic: %I64u\n", _Symbol, InpMagicNumber);
   lines += StringFormat("  Model: %s | Risk: %.2f%%\n", modelLabel, InpRiskPct);
   lines += StringFormat("  AutoTrading: %s | Chart TF: %s (Logic=H4+D1)\n",
                         algoOn ? "ON" : "OFF (Click Algo Trading!)",
                         EnumToString(_Period));
   lines += "----------------------------------------------\n";

   if(ok)
   {
      double stopDist = (InpModel == MODEL_2A_BREAKOUT_3ATR)
                        ? (InpInitialStopAtrMult * h4Atr1)
                        : MathMin(InpInitialStopAtrMult * h4Atr1, ask * (InpModel2BMaxStopPct / 100.0));
      double rb = 0, ar = 0;
      double nextLots = CalculateSafeLotSize(ask, stopDist, rb, ar);
      bool d1Bull = (d1Close1 > d1Ma60_1);
      double d1DiffPct = ((d1Close1 - d1Ma60_1) / d1Ma60_1) * 100.0;

      lines += StringFormat("  D1 Filter (Shift 1): %s (%s vs MA60 %s | %+.2f%%)\n",
                            d1Bull ? "BULLISH (Long OK)" : "BEARISH (Flat Only)",
                            DoubleToString(d1Close1, digits),
                            DoubleToString(d1Ma60_1, digits),
                            d1DiffPct);
      lines += StringFormat("  H4 Closed: %s | ATR14: %s | Spread: %s\n",
                            DoubleToString(h4Close1, digits),
                            DoubleToString(h4Atr1, digits),
                            DoubleToString(spread, digits));

      if(InpModel == MODEL_2A_BREAKOUT_3ATR)
      {
         lines += StringFormat("  2A Levels: 20K High=%s | 20K Low=%s\n",
                               DoubleToString(prev20High1, digits),
                               DoubleToString(prev20Low1, digits));
      }
      else
      {
         lines += StringFormat("  2B Level : H4 MA60=%s (%s)\n",
                               DoubleToString(h4Ma60_1, digits),
                               (h4Close1 > h4Ma60_1) ? "ABOVE" : "BELOW");
      }

      lines += StringFormat("  Next Size: %.2f lots (SL Dist %s | Risk $%.2f / Budget $%.2f)\n",
                            nextLots, DoubleToString(stopDist, digits), ar, rb);
   }
   else
   {
      lines += "  Warming up D1/H4 historical bars...\n";
   }

   lines += "----------------------------------------------\n";
   if(hasPos)
   {
      double hh = GetHighestHighSinceEntry(openTime, openPrice);
      double chanSL = ok ? NormalizeDouble(hh - InpChandelierAtrMult * h4Atr1, digits) : 0.0;
      lines += StringFormat("  POSITION : LONG %.2f lots @ %s (#%I64u)\n",
                            vol, DoubleToString(openPrice, digits), ticket);
      lines += StringFormat("  Active SL: %s | 3xATR Chandelier: %s | PnL: $%+.2f\n",
                            DoubleToString(curSL, digits),
                            DoubleToString(chanSL, digits),
                            pnl);
   }
   else
   {
      lines += "  POSITION : FLAT (Waiting for verified signal)\n";
   }

   lines += "----------------------------------------------\n";
   lines += StringFormat("  FTMO Shields: DailyDD %.2f%%/%.2f%% | TotalDD %.2f%%/%.2f%% | FriLock: %s\n",
                         dailyDD, InpMaxDailyLossBlockPct,
                         totalDD, InpMaxTotalLossBlockPct,
                         friLocked ? "LOCKED" : "OPEN");
   lines += StringFormat("  Last Note   : %s\n", g_lastActionNote);
   lines += "==============================================";

   Comment(lines);
}

//+------------------------------------------------------------------+
//| Helper: Check Terminal & Symbol Trading Permission               |
//+------------------------------------------------------------------+
bool IsTradingEnvironmentReady(string &outReason)
{
   if(!(bool)TerminalInfoInteger(TERMINAL_TRADE_ALLOWED))
   {
      outReason = "BLOCKED: Terminal Algo Trading is OFF";
      return false;
   }
   if(!(bool)MQLInfoInteger(MQL_TRADE_ALLOWED))
   {
      outReason = "BLOCKED: EA Allow Algo Trading checkbox is OFF";
      return false;
   }
   long tradeMode = SymbolInfoInteger(_Symbol, SYMBOL_TRADE_MODE);
   if(tradeMode != SYMBOL_TRADE_MODE_FULL)
   {
      outReason = "BLOCKED: Symbol trading mode is restricted/closed";
      return false;
   }
   outReason = "";
   return true;
}

//+------------------------------------------------------------------+
//| Expert Initialization                                            |
//+------------------------------------------------------------------+
int OnInit()
{
   if(InpDailyMaPeriod < 10 || InpBreakoutLookback < 5 || InpH4MaPeriod < 10 || InpAtrPeriod < 5)
   {
      Print("[v3-EA] Invalid indicator periods.");
      return INIT_PARAMETERS_INCORRECT;
   }
   if(InpRiskPct <= 0.0 || InpRiskPct > 1.0)
   {
      PrintFormat("[v3-EA] Refusing startup: InpRiskPct=%.2f%% exceeds FTMO safe 1.00%% ceiling.", InpRiskPct);
      return INIT_PARAMETERS_INCORRECT;
   }

   g_handleD1MA60 = iMA(_Symbol, PERIOD_D1, InpDailyMaPeriod, 0, MODE_SMA, PRICE_CLOSE);
   g_handleH4ATR  = iATR(_Symbol, PERIOD_H4, InpAtrPeriod);
   g_handleH4MA60 = iMA(_Symbol, PERIOD_H4, InpH4MaPeriod, 0, MODE_SMA, PRICE_CLOSE);

   if(g_handleD1MA60 == INVALID_HANDLE || g_handleH4ATR == INVALID_HANDLE || g_handleH4MA60 == INVALID_HANDLE)
   {
      Print("[v3-EA] Failed to initialize indicator handles.");
      return INIT_FAILED;
   }

   g_trade.SetExpertMagicNumber(InpMagicNumber);
   g_trade.SetDeviationInPoints(InpSlippagePoints);
   g_trade.SetTypeFilling(ResolveFillingMode(_Symbol));

   SyncDailyEquityAnchor();

   bool isTester = (bool)MQLInfoInteger(MQL_TESTER);
   // Prevent mid-bar firing when attached live; wait cleanly for the next completed H4 bar
   g_lastProcessedH4Bar   = isTester ? 0 : iTime(_Symbol, PERIOD_H4, 0);
   g_firstLiveEvalPending = (!isTester && InpSkipInitialMidTrend);

   if(_Period != PERIOD_H4)
   {
      PrintFormat("[v3-EA] Note: Attached to %s chart, but EA strictly computes on PERIOD_H4 + PERIOD_D1.",
                  EnumToString(_Period));
   }

   PrintFormat("[v3-EA] Started on %s | Model=%s | Risk=%.2f%% | Magic=%I64u | Filling=%s",
               _Symbol,
               (InpModel == MODEL_2A_BREAKOUT_3ATR ? "2A-Breakout-3ATR" : "2B-Pure-MA60"),
               InpRiskPct,
               InpMagicNumber,
               EnumToString(ResolveFillingMode(_Symbol)));

   RenderHUD();
   return INIT_SUCCEEDED;
}

//+------------------------------------------------------------------+
//| Expert Deinitialization                                          |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   if(g_handleD1MA60 != INVALID_HANDLE) IndicatorRelease(g_handleD1MA60);
   if(g_handleH4ATR  != INVALID_HANDLE) IndicatorRelease(g_handleH4ATR);
   if(g_handleH4MA60 != INVALID_HANDLE) IndicatorRelease(g_handleH4MA60);
   Comment("");
}

//+------------------------------------------------------------------+
//| Execute Once Per New Completed H4 Bar                            |
//| Returns true once market snapshot loaded and bar evaluated;      |
//| returns false only if D1/H4 history is still syncing (retry).    |
//+------------------------------------------------------------------+
bool EvaluateOnNewH4Bar()
{
   double d1Close1 = 0, d1Ma60_1 = 0, h4Close1 = 0, h4Close2 = 0;
   double h4Atr1 = 0, h4Ma60_1 = 0, h4Ma60_2 = 0;
   double prev20High1 = 0, prev20Low1 = 0, prev20High2 = 0;

   if(!LoadMarketSnapshot(d1Close1, d1Ma60_1, h4Close1, h4Close2,
                          h4Atr1, h4Ma60_1, h4Ma60_2,
                          prev20High1, prev20Low1, prev20High2))
   {
      g_lastActionNote = "Syncing D1/H4 history - will retry on next tick";
      return false;
   }

   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double point = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   if(ask <= 0.0 || bid <= 0.0)
      return false;

   ulong ticket = 0;
   double openPrice = 0, curSL = 0, vol = 0, pnl = 0;
   datetime openTime = 0;
   bool hasPos = FindOurOpenLongPosition(ticket, openPrice, curSL, openTime, vol, pnl);
   string envErr = "";

   // =================================================================
   // PART A: MANAGE EXISTING LONG POSITION (EXITS & CHANDELIER TRAIL)
   // =================================================================
   if(hasPos)
   {
      g_firstLiveEvalPending = false;

      if(InpModel == MODEL_2A_BREAKOUT_3ATR)
      {
         // 1. 20K Reverse Low Exit (closed H4 bar < prev 20K low)
         if(h4Close1 < prev20Low1)
         {
            if(!IsTradingEnvironmentReady(envErr))
            {
               g_lastActionNote = envErr;
               Print("[v3-EA] ", g_lastActionNote);
               return true;
            }
            if(g_trade.PositionClose(ticket))
            {
               g_lastActionNote = StringFormat("2A EXIT: H4 Close %s < 20K Low %s",
                                               DoubleToString(h4Close1, digits),
                                               DoubleToString(prev20Low1, digits));
               Print("[v3-EA] ", g_lastActionNote);
            }
            else
            {
               g_lastActionNote = StringFormat("2A EXIT FAILED: ret=%u", g_trade.ResultRetcode());
               Print("[v3-EA] ", g_lastActionNote);
            }
            return true;
         }

         // 2. 3.0 x ATR14 Chandelier Trailing Stop (monotonic upward only)
         double highestHigh = GetHighestHighSinceEntry(openTime, openPrice);
         double newChandelier = NormalizeDouble(highestHigh - InpChandelierAtrMult * h4Atr1, digits);
         double stopsLevelDist = MathMax((double)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL),
                                         (double)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_FREEZE_LEVEL)) * point;
         double minStepDist = InpMinTrailStepPoints * point;

         // Conservative gap-through-chandelier parity: if new bar opened <= chandelier, close at market
         if(newChandelier > curSL && bid <= newChandelier)
         {
            if(!IsTradingEnvironmentReady(envErr))
            {
               g_lastActionNote = envErr;
               Print("[v3-EA] ", g_lastActionNote);
               return true;
            }
            if(g_trade.PositionClose(ticket))
            {
               g_lastActionNote = StringFormat("2A CHANDELIER HIT: Bid %s <= %s",
                                               DoubleToString(bid, digits),
                                               DoubleToString(newChandelier, digits));
               Print("[v3-EA] ", g_lastActionNote);
            }
            return true;
         }

         // Otherwise raise broker SL upward when improved by at least InpMinTrailStepPoints
         if(newChandelier > curSL + minStepDist && newChandelier < (bid - stopsLevelDist))
         {
            if(!IsTradingEnvironmentReady(envErr))
            {
               g_lastActionNote = envErr;
               Print("[v3-EA] ", g_lastActionNote);
               return true;
            }
            if(g_trade.PositionModify(ticket, newChandelier, 0.0))
            {
               g_lastActionNote = StringFormat("2A TRAIL SL RAISED: %s -> %s",
                                               DoubleToString(curSL, digits),
                                               DoubleToString(newChandelier, digits));
               Print("[v3-EA] ", g_lastActionNote);
            }
            else
            {
               PrintFormat("[v3-EA] Trail SL modify failed: ret=%u (%s)",
                           g_trade.ResultRetcode(), g_trade.ResultRetcodeDescription());
            }
         }
         else
         {
            g_lastActionNote = StringFormat("2A HOLD: SL=%s | Chandelier=%s",
                                            DoubleToString(curSL, digits),
                                            DoubleToString(newChandelier, digits));
         }
      }
      else // MODEL_2B_PURE_MA60
      {
         if(h4Close1 < h4Ma60_1)
         {
            if(!IsTradingEnvironmentReady(envErr))
            {
               g_lastActionNote = envErr;
               Print("[v3-EA] ", g_lastActionNote);
               return true;
            }
            if(g_trade.PositionClose(ticket))
            {
               g_lastActionNote = StringFormat("2B EXIT: H4 Close %s < H4 MA60 %s",
                                               DoubleToString(h4Close1, digits),
                                               DoubleToString(h4Ma60_1, digits));
               Print("[v3-EA] ", g_lastActionNote);
            }
            else
            {
               g_lastActionNote = StringFormat("2B EXIT FAILED: ret=%u", g_trade.ResultRetcode());
               Print("[v3-EA] ", g_lastActionNote);
            }
            return true;
         }
         g_lastActionNote = StringFormat("2B HOLD: H4 Close %s > MA60 %s",
                                         DoubleToString(h4Close1, digits),
                                         DoubleToString(h4Ma60_1, digits));
      }
      return true;
   }

   // =================================================================
   // PART B: FLAT - CHECK VERIFIED ENTRY SIGNAL + FTMO SAFETY SHIELDS
   // =================================================================
   bool entrySignal = false;
   bool wasAlreadyMidTrend = false;

   if(InpModel == MODEL_2A_BREAKOUT_3ATR)
   {
      bool dailyBull = (d1Close1 > d1Ma60_1);
      bool broke20H  = (h4Close1 > prev20High1);
      wasAlreadyMidTrend = (h4Close2 > prev20High2);
      entrySignal = (dailyBull && broke20H);

      if(!dailyBull)
         g_lastActionNote = StringFormat("2A FLAT: D1 %s <= MA60 %s",
                                         DoubleToString(d1Close1, digits),
                                         DoubleToString(d1Ma60_1, digits));
      else if(!broke20H)
         g_lastActionNote = StringFormat("2A WATCH: D1 Bullish, H4 %s <= 20K High %s",
                                         DoubleToString(h4Close1, digits),
                                         DoubleToString(prev20High1, digits));
   }
   else // MODEL_2B_PURE_MA60
   {
      bool aboveMa = (h4Close1 > h4Ma60_1);
      wasAlreadyMidTrend = (h4Close2 > h4Ma60_2);
      entrySignal = aboveMa;

      if(!aboveMa)
         g_lastActionNote = StringFormat("2B FLAT: H4 %s <= MA60 %s",
                                         DoubleToString(h4Close1, digits),
                                         DoubleToString(h4Ma60_1, digits));
   }

   if(g_firstLiveEvalPending)
   {
      g_firstLiveEvalPending = false;
      if(entrySignal && wasAlreadyMidTrend)
      {
         g_lastActionNote = "Skipped 1st startup bar (already mid-trend, no chasing)";
         Print("[v3-EA] ", g_lastActionNote);
         return true;
      }
   }

   if(!entrySignal)
      return true;

   // --- Terminal & Broker Permission Check ---
   envErr = "";
   if(!IsTradingEnvironmentReady(envErr))
   {
      g_lastActionNote = envErr;
      Print("[v3-EA] ", g_lastActionNote);
      return true;
   }

   // --- FTMO Safety Shield 1: Daily Loss Circuit Breaker ---
   double dailyDD = GetDailyDrawdownPct();
   if(dailyDD >= InpMaxDailyLossBlockPct)
   {
      g_lastActionNote = StringFormat("BLOCKED: DailyDD %.2f%% >= %.2f%% breaker",
                                      dailyDD, InpMaxDailyLossBlockPct);
      Print("[v3-EA] ", g_lastActionNote);
      return true;
   }

   // --- FTMO Safety Shield 2: Total Loss Circuit Breaker ---
   double totalDD = GetTotalDrawdownPct();
   if(totalDD >= InpMaxTotalLossBlockPct)
   {
      g_lastActionNote = StringFormat("BLOCKED: TotalDD %.2f%% >= %.2f%% breaker",
                                      totalDD, InpMaxTotalLossBlockPct);
      Print("[v3-EA] ", g_lastActionNote);
      return true;
   }

   // --- FTMO Safety Shield 3: Friday Pre-Close Gap Trading Lock ---
   if(IsFridayPreCloseBlocked())
   {
      g_lastActionNote = "BLOCKED: Friday pre-close Gap Trading lock";
      Print("[v3-EA] ", g_lastActionNote);
      return true;
   }

   // --- FTMO Safety Shield 4: Abnormal Spread Filter ---
   double spread = ask - bid;
   double maxSpread = h4Atr1 * (InpMaxSpreadPctOfAtr / 100.0);
   if(InpMaxSpreadPctOfAtr > 0.0 && spread > maxSpread)
   {
      g_lastActionNote = StringFormat("BLOCKED: Spread %s > %.1f%% ATR (%s)",
                                      DoubleToString(spread, digits),
                                      InpMaxSpreadPctOfAtr,
                                      DoubleToString(maxSpread, digits));
      Print("[v3-EA] ", g_lastActionNote);
      return true;
   }

   // --- Compute Initial Hard Stop & Exact Floored Lot Size ---
   double stopDist = (InpModel == MODEL_2A_BREAKOUT_3ATR)
                     ? (InpInitialStopAtrMult * h4Atr1)
                     : MathMin(InpInitialStopAtrMult * h4Atr1, ask * (InpModel2BMaxStopPct / 100.0));

   double stopsLevelDist = (double)SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) * point;
   if(stopDist <= stopsLevelDist || stopDist <= 0.0)
   {
      g_lastActionNote = "BLOCKED: Stop distance violates broker stops level";
      Print("[v3-EA] ", g_lastActionNote);
      return true;
   }

   double slPrice = NormalizeDouble(ask - stopDist, digits);
   double riskBudget = 0.0, actualRisk = 0.0;
   double lots = CalculateSafeLotSize(ask, stopDist, riskBudget, actualRisk);

   if(lots <= 0.0)
   {
      g_lastActionNote = StringFormat("BLOCKED: Computed lots < min vol (Budget $%.2f)", riskBudget);
      Print("[v3-EA] ", g_lastActionNote);
      return true;
   }

   // --- Margin Sanity Check ---
   double marginRequired = 0.0;
   if(OrderCalcMargin(ORDER_TYPE_BUY, _Symbol, lots, ask, marginRequired))
   {
      double freeMargin = AccountInfoDouble(ACCOUNT_MARGIN_FREE);
      if(marginRequired > freeMargin * 0.90)
      {
         g_lastActionNote = StringFormat("BLOCKED: Margin $%.2f > 90%% FreeMargin $%.2f",
                                         marginRequired, freeMargin);
         Print("[v3-EA] ", g_lastActionNote);
         return true;
      }
   }

   // --- Execute Market BUY with Hard SL Attached Immediately ---
   string comment = StringFormat("%s_%s", InpOrderComment,
                                 (InpModel == MODEL_2A_BREAKOUT_3ATR ? "2A" : "2B"));
   if(g_trade.Buy(lots, _Symbol, ask, slPrice, 0.0, comment))
   {
      g_lastActionNote = StringFormat("LONG %.2f @ %s | SL %s | Risk $%.2f",
                                      lots,
                                      DoubleToString(ask, digits),
                                      DoubleToString(slPrice, digits),
                                      actualRisk);
      Print("[v3-EA] ", g_lastActionNote);
   }
   else
   {
      g_lastActionNote = StringFormat("BUY FAILED: ret=%u (%s)",
                                      g_trade.ResultRetcode(), g_trade.ResultRetcodeDescription());
      Print("[v3-EA] ", g_lastActionNote);
   }
   return true;
}

//+------------------------------------------------------------------+
//| Expert Tick Function                                             |
//+------------------------------------------------------------------+
void OnTick()
{
   SyncDailyEquityAnchor();

   datetime currentH4Bar = iTime(_Symbol, PERIOD_H4, 0);
   if(currentH4Bar <= 0)
      return;

   if(currentH4Bar != g_lastProcessedH4Bar)
   {
      if(EvaluateOnNewH4Bar())
         g_lastProcessedH4Bar = currentH4Bar;
      RenderHUD();
      return;
   }

   // Refresh HUD lightly on regular ticks (disabled during optimization)
   if(InpShowChartHUD && !(bool)MQLInfoInteger(MQL_OPTIMIZATION))
   {
      static datetime lastHudRefresh = 0;
      datetime now = TimeCurrent();
      if(now - lastHudRefresh >= 5)
      {
         lastHudRefresh = now;
         RenderHUD();
      }
   }
}
//+------------------------------------------------------------------+
