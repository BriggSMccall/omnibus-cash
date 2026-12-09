// Free-form issuer messages can echo card data or contact details. Only fixed diagnostic
// labels, derived from the error envelope, may leave this parser.
const signals = {
  mobile: /mobile|telephone|phone|sms|手机|电话号码/i,
  calling_code: /dial(?:ing)?[ _-]*code|country[ _-]*(?:code|prefix)|mobileprefix|国家区号/i,
  region: /country|region|territory|jurisdiction|nationality|国家|地区/i,
  holder_name: /name|姓名/i,
  verification:
    /pay.?code|payment password|verify payment|authorization|forbidden|verification|authenticate|支付密码|验证/i,
  session: /logged in|sign in|session|unauthenticated|unauthorized|登录/i,
  program: /provider|program|channel|card.?bin|bin.?id|card.?type|卡段|通道/i,
  tag: /\btags?\b|标签/i,
  identity: /\bkyc\b|identity|real.?name|id.?document|实名认证|实名|证件/i,
  billing_address: /address|postal|zip.?code|地址/i,
  email: /e.?mail|邮箱/i,
  pin: /\bpin\b/i,
  three_ds: /3d[ _-]*(?:s|secure)/i,
  balance: /balance|funds|余额/i,
  currency: /currency|\b(?:usd|gbp)\b|币种/i,
  amount: /amount|minimum|maximum|金额|最低|最高/i,
  inventory: /inventory|out of stock|sold out|库存|售罄/i,
  limit: /limit|quota|slots?|number of cards|card count|too many|too frequent|上限|限额|频繁|数量/i,
  risk: /risk|compliance|fraud|suspicious|security policy|风控|风险/i,
  restricted: /restrict|blocked|disabled|permission|suspend|banned|权限|限制|封禁/i,
  unsupported: /unsupported|not (?:yet )?(?:support|allowed|permitted)|does not support|不支持/i,
  invalid: /invalid|bad parameter|malformed|format|incorrect|illegal|参数|格式|无效|错误/i,
  required: /required|missing|mandatory|cannot be (?:blank|empty|null)|必填|不能为空/i,
  duplicate: /duplicate|already|repeat|重复|已存在/i,
  used: /been used|in use|occupied|linked to|bound to|registered|已使用|已绑定/i,
  payment: /payment|pay.?code|password|支付|密码/i,
  declined: /reject|refus|declin|denied|拒绝/i,
  ip_address: /\bip\b|ipaddress|allowlist|whitelist|白名单/i,
  disabled: /not enabled|not activated|not open|not available|not permitted|未开通/i,
  merchant: /tenant|merchant|business account|商户/i,
  terms: /agreement|terms of|consent|协议/i,
  blocked_location: /geographic|geolocat|location|residency|居住地/i,
  daily: /today|daily|per day|24 hours|当天|今日|每天/i,
  processing: /pending|processing|in progress|already in|处理中/i,
  account: /account|user status|账户|账号/i,
  suspended: /frozen|suspended|freeze|冻结/i,
  invalid_parameter: /bad parameter|invalid (?:request )?param|parameter error|参数错误/i,
  expired: /expired|timed out|过期/i,
  internal_error: /internal error|server error|system error|system busy|系统错误|系统异常/i,
  wallet: /wallet|钱包/i,
  business: /business|enterprise|corporat|company|企业/i,
  virtual_number: /virtual (?:phone|mobile|number)|voip|虚拟号/i,
  physical_sim: /physical (?:sim|number)|real (?:phone|mobile)|实体卡/i,
  new_user: /new user|first card|first time|first order|首次/i,
  funding: /top.?up|deposit|recharge|funding|充值/i,
  usd: /\busd\b|美元/i,
  gbp: /\bgbp\b|英镑/i,
  insufficient: /insufficient|not enough|不足/i,
  length: /too long|length|characters|too short|长度/i,
  unavailable: /unavailable|maintenance|downstream|outage|timeout|temporarily|try again later|维护|暂时|超时/i,
  issuer: /bank|issuer|issuing failed|issue failed|fail(?:ed)? to issue|开卡失败|银行/i,
  support: /contact|customer service|account manager|客服|客户经理/i,
} as const;
type Signal = keyof typeof signals;
const labels = Object.keys(signals) as Signal[];
type Envelope = Record<string, unknown>;
const isObject = (v: unknown): v is Envelope => !!v && typeof v === "object" && !Array.isArray(v);
export function issuerSignals(body: Envelope | null): Signal[] {
  if (!body) return [];
  const parts: string[] = [];
  // Never traverse the payment result or the request that may be echoed in an error.
  function collect(v: unknown, depth: number) {
    if (depth > 3 || parts.length >= 32) return;
    if (typeof v === "string") parts.push(v.slice(0, 400));
    else if (Array.isArray(v)) v.slice(0, 8).forEach((x) => collect(x, depth + 1));
    else if (isObject(v)) {
      for (const [k, x] of Object.entries(v).slice(0, 16)) {
        if (
          /^(?:field|fieldName|message|msg|reason|detail|error|errors|description|errorMessage|errorCode|status|parameter|property)$/i.test(
            k,
          )
        )
          collect(x, depth + 1);
        else if (
          /^(?:mobile|phone|mobilePrefix|tags?|name|firstName|lastName|countryCode|address|amount|providerId|currency|email|pin|cardBinId|payCode)$/i.test(
            k,
          )
        ) {
          parts.push(k);
          collect(x, depth + 1);
        }
      }
    }
  }
  for (const k of ["message", "msg", "code", "error", "errors", "errorMessage", "reason", "detail", "extra"])
    collect(body[k], 0);
  if (isObject(body.result))
    for (const k of ["message", "msg", "error", "errors", "reason"]) collect(body.result[k], 0);
  if (isObject(body.extra) && body.extra.status === "INIT") parts.push("verify payment");
  const text = parts.join(" ").replace(/[_-]+/g, " ");
  return labels.filter((label) => signals[label].test(text));
}

// Apply the same boundary to injected adapters. Never store an arbitrary upstream string.
export function safeIssuerDetail(d: {
  code: string | null;
  httpStatus: number | null;
  signals?: string[];
  hint: string | null;
}) {
  const code = d.code && /^-?[0-9]{1,8}$/.test(d.code) ? d.code : null;
  const http =
    d.httpStatus !== null && Number.isInteger(d.httpStatus) && d.httpStatus >= 100 && d.httpStatus <= 599
      ? d.httpStatus
      : null;
  const hint = d.hint && ["tag", "name", "authorization", "balance"].includes(d.hint) ? d.hint : null;
  return { http, code, hint, signals: labels.filter((k) => d.signals?.includes(k)) };
}
