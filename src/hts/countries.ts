export const COUNTRY_ALIASES: Record<string, string> = {
  USA: "US", "UNITED STATES": "US", "UNITED STATES OF AMERICA": "US", AMERICA: "US",
  UK: "GB", "UNITED KINGDOM": "GB", "GREAT BRITAIN": "GB", BRITAIN: "GB", ENGLAND: "GB",
  MEXICO: "MX", CANADA: "CA", CHINA: "CN", "PEOPLES REPUBLIC OF CHINA": "CN", PRC: "CN",
  JAPAN: "JP", "SOUTH KOREA": "KR", KOREA: "KR", "REPUBLIC OF KOREA": "KR",
  "NORTH KOREA": "KP", "DPRK": "KP", GERMANY: "DE", FRANCE: "FR", ITALY: "IT", SPAIN: "ES",
  VIETNAM: "VN", "VIET NAM": "VN", INDIA: "IN", TAIWAN: "TW", INDONESIA: "ID",
  NETHERLANDS: "NL", HOLLAND: "NL", TURKEY: "TR", TURKIYE: "TR", UAE: "AE",
  BRASIL: "BR", "RUSSIAN FEDERATION": "RU", RUSSIA: "RU", CUBA: "CU", BELARUS: "BY",
  AUSTRALIA: "AU", SINGAPORE: "SG", ISRAEL: "IL", JORDAN: "JO", CHILE: "CL", COLOMBIA: "CO",
  PERU: "PE", PANAMA: "PA", MOROCCO: "MA", OMAN: "OM", BAHRAIN: "BH",
};

export function normalizeCountryKey(input: string): string {
  return String(input ?? "").trim().toUpperCase().replace(/[.]/g, "").replace(/\s+/g, " ");
}
