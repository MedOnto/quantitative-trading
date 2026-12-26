/**
 * Starting expressions for cross-sectional factor research. Each one is a
 * plain DSL series expression evaluated at a bar's close; none is tuned or
 * validated. The sign of the measured IC, not the label, says which way a
 * factor pointed on the sample. Screening many of them is itself a search:
 * whatever looks good here still has to pass a research protocol.
 */
export interface FactorEntry {
  id: string;
  name: string;
  family: string;
  expr: string;
  idea: string;
}

export const FACTOR_LIBRARY: FactorEntry[] = [
  { id: "mom-5", name: "5 根动量", family: "动量", expr: "roc(close, 5)", idea: "近期涨幅较大的标的继续偏强" },
  { id: "mom-10", name: "10 根动量", family: "动量", expr: "roc(close, 10)", idea: "同上，窗口更长" },
  { id: "mom-20", name: "20 根动量", family: "动量", expr: "roc(close, 20)", idea: "中期动量" },
  { id: "mom-60", name: "60 根动量", family: "动量", expr: "roc(close, 60)", idea: "长期动量" },
  { id: "mom-120", name: "120 根动量", family: "动量", expr: "roc(close, 120)", idea: "更长期的动量" },
  { id: "mom-skip", name: "跳过近期的动量", family: "动量", expr: "roc(close, 60) - roc(close, 5)", idea: "长期动量剔除最近 5 根，避开短期反转" },
  { id: "rev-1", name: "1 根反转", family: "反转", expr: "-roc(close, 1)", idea: "上一根跌得多的标的倾向回弹" },
  { id: "rev-3", name: "3 根反转", family: "反转", expr: "-roc(close, 3)", idea: "短期超跌回弹" },
  { id: "rev-5", name: "5 根反转", family: "反转", expr: "-roc(close, 5)", idea: "短期超跌回弹，窗口更长" },
  { id: "ma-gap-20", name: "偏离 20 均线（反向）", family: "反转", expr: "-(close / sma(close, 20) - 1)", idea: "价格低于均线越多，回归力量越强" },
  { id: "zscore-rev-20", name: "20 根 Z 分数（反向）", family: "反转", expr: "-zscore(close, 20)", idea: "价格相对近期分布偏低者回归" },
  { id: "rsi-rev-14", name: "RSI(14) 反向", family: "反转", expr: "50 - rsi(close, 14)", idea: "超卖者回弹、超买者回落" },
  { id: "bb-pos-20", name: "布林带位置（反向）", family: "反转", expr: "-((close - bb_lower(close, 20, 2)) / (bb_upper(close, 20, 2) - bb_lower(close, 20, 2)))", idea: "靠近下轨者回弹" },
  { id: "vol-20", name: "20 根波动率", family: "波动", expr: "rvol(20)", idea: "波动大的标的风险溢价更高（或更差，由 IC 符号决定）" },
  { id: "vol-60", name: "60 根波动率", family: "波动", expr: "rvol(60)", idea: "同上，窗口更长" },
  { id: "natr-14", name: "ATR 占价格比例", family: "波动", expr: "natr(14)", idea: "以真实波幅衡量的波动" },
  { id: "range-20", name: "20 根区间宽度", family: "波动", expr: "(highest(high, 20) - lowest(low, 20)) / close", idea: "近期价格区间相对宽度" },
  { id: "vol-of-vol", name: "波动率的波动", family: "波动", expr: "stdev(rvol(10), 20)", idea: "波动不稳定的标的" },
  { id: "adx-14", name: "ADX(14) 趋势强度", family: "趋势强度", expr: "adx(14)", idea: "趋势越强越适合顺势" },
  { id: "di-diff-14", name: "方向指标差", family: "趋势强度", expr: "plus_di(14) - minus_di(14)", idea: "上行力量减下行力量" },
  { id: "trend-ma", name: "20/60 均线比", family: "趋势强度", expr: "sma(close, 20) / sma(close, 60) - 1", idea: "短均线高于长均线表示上行趋势" },
  { id: "ema-gap", name: "EMA12/EMA26 比", family: "趋势强度", expr: "ema(close, 12) / ema(close, 26) - 1", idea: "指数均线的趋势差" },
  { id: "macd-norm", name: "MACD 占价格比例", family: "趋势强度", expr: "macd(close, 12, 26) / close", idea: "MACD 去除价格量纲后可跨标的比较" },
  { id: "macd-hist-norm", name: "MACD 柱占价格比例", family: "趋势强度", expr: "macd_hist(close, 12, 26, 9) / close", idea: "趋势加速度" },
  { id: "breakout-pos-20", name: "20 根通道位置", family: "位置", expr: "(close - lowest(low, 20)) / (highest(high, 20) - lowest(low, 20))", idea: "越接近区间上沿越强" },
  { id: "dist-high-60", name: "距 60 根高点", family: "位置", expr: "close / highest(high, 60) - 1", idea: "离阶段高点越近越强（值为非正）" },
  { id: "dist-low-60", name: "距 60 根低点", family: "位置", expr: "close / lowest(low, 60) - 1", idea: "离阶段低点越远越强" },
  { id: "vol-surge-20", name: "放量程度", family: "成交量", expr: "volume / sma(volume, 20)", idea: "成交量相对均值放大" },
  { id: "vol-trend", name: "成交量趋势", family: "成交量", expr: "sma(volume, 5) / sma(volume, 20) - 1", idea: "近期成交量升温" },
  { id: "vwap-gap-20", name: "偏离 VWAP", family: "成交量", expr: "close / vwap(20) - 1", idea: "价格高于成交量加权均价" },
  { id: "up-volume", name: "放量上涨", family: "成交量", expr: "roc(close, 3) * volume / sma(volume, 20)", idea: "上涨伴随放量" },
  { id: "illiquidity-20", name: "非流动性", family: "成交量", expr: "sma(abs(roc(close, 1)), 20) / sma(volume * close, 20)", idea: "单位成交额引起的价格变动越大越不流动" },
  { id: "gap-open", name: "开盘跳空", family: "K 线形态", expr: "open / lag(close, 1) - 1", idea: "相对上一收盘的跳空" },
  { id: "body-ratio", name: "实体占比", family: "K 线形态", expr: "(close - open) / (high - low)", idea: "阳线实体越饱满越强" },
  { id: "upper-shadow", name: "上影线占比", family: "K 线形态", expr: "(high - max(open, close)) / (high - low)", idea: "上影线越长，抛压越大" },
];
