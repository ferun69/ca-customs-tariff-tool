export interface ParsedRate {
  kind: "free" | "ad_valorem" | "specific" | "compound" | "see_reference" | "text" | "empty";
  text: string | null;
  ad_valorem_percent: number | null;
  specific_amount: number | null;
  specific_unit: string | null;
  specific_currency: "USD" | "cents" | null;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const round4 = (n: number) => Math.round((n + Number.EPSILON) * 10000) / 10000;

export function parseRate(rate: string | null | undefined): ParsedRate {
  const text = (rate ?? "").trim();
  if (!text) {
    return { kind: "empty", text: null, ad_valorem_percent: null, specific_amount: null, specific_unit: null, specific_currency: null };
  }
  if (/^free$/i.test(text) || /^no change\.?$/i.test(text)) {
    return { kind: "free", text, ad_valorem_percent: 0, specific_amount: null, specific_unit: null, specific_currency: null };
  }
  if (/^(see |the duty|the rate|a duty)/i.test(text)) {
    return { kind: "see_reference", text, ad_valorem_percent: null, specific_amount: null, specific_unit: null, specific_currency: null };
  }
  const adOnly = text.match(/^(\d+(?:\.\d+)?)\s*%$/);
  if (adOnly) {
    return { kind: "ad_valorem", text, ad_valorem_percent: parseFloat(adOnly[1]), specific_amount: null, specific_unit: null, specific_currency: null };
  }

  const compound = text.match(
    /^(?:(\d+(?:\.\d+)?)\s*¢|\$(\d+(?:\.\d+)?))\s*\/\s*([A-Za-z.]+)\s*\+\s*(\d+(?:\.\d+)?)\s*%$/i,
  );
  if (compound) {
    const cents = compound[1] !== undefined;
    return {
      kind: "compound",
      text,
      ad_valorem_percent: parseFloat(compound[4]),
      specific_amount: cents ? parseFloat(compound[1]) : parseFloat(compound[2]),
      specific_unit: compound[3].toLowerCase(),
      specific_currency: cents ? "cents" : "USD",
    };
  }

  const specific = text.match(/^(?:(\d+(?:\.\d+)?)\s*¢|\$(\d+(?:\.\d+)?))\s*(?:\/\s*|\s+)([A-Za-z.]+)$/i)
    ?? text.match(/^(\d+(?:\.\d+)?)\s*¢\s+each$/i);
  if (specific) {
    if (specific[0].toLowerCase().includes("each") && specific[1] && !specific[2]) {
      return {
        kind: "specific", text, ad_valorem_percent: null,
        specific_amount: parseFloat(specific[1]), specific_unit: "each", specific_currency: "cents",
      };
    }
    const cents = specific[1] !== undefined && specific[2] === undefined && text.includes("¢");
    const amount = cents ? parseFloat(specific[1]) : parseFloat(specific[2] ?? specific[1]);
    const unit = (specific[3] ?? "each").toLowerCase();
    return {
      kind: "specific", text, ad_valorem_percent: null,
      specific_amount: amount, specific_unit: unit, specific_currency: text.includes("$") ? "USD" : "cents",
    };
  }

  if (/\d/.test(text) && /[%¢$]/.test(text)) {
    return { kind: "text", text, ad_valorem_percent: null, specific_amount: null, specific_unit: null, specific_currency: null };
  }
  return { kind: "text", text, ad_valorem_percent: null, specific_amount: null, specific_unit: null, specific_currency: null };
}

function unitMatches(unit: string | null, quantity?: number, weightKg?: number): { qty: number | null; used: string | null } {
  if (!unit) return { qty: null, used: null };
  const u = unit.toLowerCase().replace(/\.$/, "");
  if (["kg", "kgs", "kilogram", "kilograms"].includes(u)) {
    return { qty: weightKg ?? null, used: "weight_kg" };
  }
  if (["liter", "liters", "litre", "litres", "l"].includes(u)) {
    return { qty: quantity ?? null, used: "quantity" };
  }
  if (["each", "no", "head", "doz", "prs", "t"].includes(u) || u === "no.") {
    return { qty: quantity ?? null, used: "quantity" };
  }
  return { qty: quantity ?? weightKg ?? null, used: quantity !== undefined ? "quantity" : weightKg !== undefined ? "weight_kg" : null };
}

export interface DutyCalc {
  parsed: ParsedRate;
  estimated_duty_usd: number | null;
  calculable: boolean;
  reason: string | null;
}

export function calculateDuty(
  rateText: string | null | undefined,
  customsValue: number,
  quantity?: number,
  weightKg?: number,
): DutyCalc {
  const parsed = parseRate(rateText);
  if (parsed.kind === "empty") {
    return { parsed, estimated_duty_usd: null, calculable: false, reason: "No duty rate is published on this line." };
  }
  if (parsed.kind === "free") {
    return { parsed, estimated_duty_usd: 0, calculable: true, reason: null };
  }
  if (parsed.kind === "ad_valorem" && parsed.ad_valorem_percent !== null) {
    return { parsed, estimated_duty_usd: round2(customsValue * parsed.ad_valorem_percent / 100), calculable: true, reason: null };
  }
  if (parsed.kind === "specific" && parsed.specific_amount !== null) {
    const { qty, used } = unitMatches(parsed.specific_unit, quantity, weightKg);
    if (qty === null) {
      return {
        parsed, estimated_duty_usd: null, calculable: false,
        reason: `Specific rate "${parsed.text}" needs ${parsed.specific_unit === "kg" ? "weight_kg" : "quantity"} to calculate duty.`,
      };
    }
    const dollars = parsed.specific_currency === "cents" ? parsed.specific_amount / 100 : parsed.specific_amount;
    return { parsed, estimated_duty_usd: round2(dollars * qty), calculable: true, reason: used ? `Calculated from ${used}.` : null };
  }
  if (parsed.kind === "compound" && parsed.specific_amount !== null && parsed.ad_valorem_percent !== null) {
    const { qty } = unitMatches(parsed.specific_unit, quantity, weightKg);
    if (qty === null) {
      return {
        parsed, estimated_duty_usd: null, calculable: false,
        reason: `Compound rate "${parsed.text}" needs ${parsed.specific_unit === "kg" ? "weight_kg" : "quantity"} plus customs value.`,
      };
    }
    const dollars = parsed.specific_currency === "cents" ? parsed.specific_amount / 100 : parsed.specific_amount;
    const duty = dollars * qty + customsValue * parsed.ad_valorem_percent / 100;
    return { parsed, estimated_duty_usd: round2(duty), calculable: true, reason: null };
  }
  return {
    parsed, estimated_duty_usd: null, calculable: false,
    reason: `Rate "${parsed.text}" is not a simple ad valorem, specific, or compound expression and is returned as published.`,
  };
}

export { round2, round4 };
