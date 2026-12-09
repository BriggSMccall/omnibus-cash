import { CARD_PHONE_COUNTRIES } from "./card-countries.ts";
/** Application contact model. Provider adapters must map it to a verified request schema. */
export interface CardPhone {
  mobilePrefix: string;
  mobile: string;
}
export function cardPhone(prefix: unknown, number: unknown): CardPhone {
  if (typeof prefix !== "string" || typeof number !== "string")
    throw Error("Enter the cardholder's mobile number and country calling code.");
  const mobilePrefix = prefix.trim(),
    mobile = number.trim().replace(/[ ()-]/g, "");
  if (
    !/^\+[1-9]\d{0,3}$/.test(mobilePrefix) ||
    !/^\d{4,14}$/.test(mobile) ||
    mobilePrefix.length - 1 + mobile.length > 15 ||
    mobilePrefix.length - 1 + mobile.length < 7
  )
    throw Error("Enter a country calling code such as +44 and a mobile number without that code.");
  if (!CARD_PHONE_COUNTRIES.some((c) => c.prefix === mobilePrefix))
    throw Error("This mobile country code is not supported by the card issuer.");
  return { mobilePrefix, mobile };
}
