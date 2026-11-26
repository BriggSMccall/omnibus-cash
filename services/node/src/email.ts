// Email verifies access to an encrypted backup. Passwords and recovery words never reach this service.
// Only an HMAC of the normalized email is retained; Resend sees the address to deliver the code.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { DatabaseSync as Db } from "node:sqlite";
import { HttpError } from "./http.ts";
import type { Handler } from "./http.ts";
import { obj } from "./parse.ts";

export interface EmailConfig {
  apiKey: string;
  from: string;
  secret: string;
}
type Envelope = { v: 1; source: "words" | "key"; salt: string; iterations: number; iv: string; ct: string };
type Challenge = { email: string; code: string; expires: number; attempts: number };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const invalid = () => new HttpError(401, "This code has expired or is incorrect. Request a new one.");

function envelopeOf(value: unknown): Envelope {
  const v = obj(value, "encrypted backup");
  const base64 = (name: string, sizes: number[]) => {
    const text = v[name];
    if (
      typeof text !== "string" ||
      !sizes.includes(Buffer.from(text, "base64").length) ||
      Buffer.from(text, "base64").toString("base64") !== text
    ) {
      throw new HttpError(400, "Invalid encrypted backup.");
    }
    return text;
  };
  if (v.v !== 1 || v.iterations !== 600_000) throw new HttpError(400, "Unsupported encrypted backup.");
  const source = v.source ?? "words";
  if (source !== "words" && source !== "key") throw new HttpError(400, "Unsupported encrypted backup.");
  // 12 or 24 words' entropy, or a 32-byte key, each with its 16-byte tag. No public key or handle comes with it.
  const ct = base64("ct", source === "key" ? [48] : [32, 48]);
  return { v: 1, source, salt: base64("salt", [16]), iterations: 600_000, iv: base64("iv", [12]), ct };
}

export function resendMailer(config: EmailConfig): (email: string, code: string) => Promise<void> {
  return async (email, code) => {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: config.from,
          to: [email],
          subject: "Your Omnibus sign-in code",
          text: `Your Omnibus sign-in code is ${code}. It expires in 10 minutes. Never share this code. If you did not request it, ignore this email.`,
        }),
      });
      if (!response.ok) throw new Error("delivery failed");
    } catch {
      throw new HttpError(503, "Email delivery is unavailable. Try again later or import your recovery words.");
    }
  };
}

export class EmailAccess {
  private readonly db: Db;
  private readonly config?: EmailConfig;
  private readonly deliver: (email: string, code: string) => Promise<void>;
  private readonly now: () => number;
  constructor(
    db: Db,
    config?: EmailConfig,
    deliver?: (email: string, code: string) => Promise<void>,
    now = Date.now,
  ) {
    this.db = db;
    this.config = config;
    this.now = now;
    if (config && config.secret.length < 32) throw new Error("EMAIL_AUTH_SECRET needs at least 32 characters");
    this.deliver = deliver ?? (config ? resendMailer(config) : async () => {});
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_vaults (email TEXT PRIMARY KEY, envelope TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS email_challenges (id TEXT PRIMARY KEY, email TEXT NOT NULL, code TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS email_sessions (id TEXT PRIMARY KEY, email TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS email_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL);
    `);
  }
  get enabled() {
    return !!this.config;
  }
  private mac(value: string) {
    return createHmac("sha256", this.config!.secret).update(value).digest("hex");
  }
  private ready() {
    if (!this.enabled)
      throw new HttpError(
        503,
        "Email sign-in is not available yet. Use a recovery phrase or create a local account.",
      );
  }
  private limit(key: string, max: number, window: number) {
    const now = this.now();
    const r = this.db.prepare("SELECT count, until FROM email_limits WHERE key = ?").get(key) as
      { count: number; until: number } | undefined;
    if (r && r.until > now && r.count >= max)
      throw new HttpError(429, "Too many attempts. Please try again later.");
    this.db
      .prepare("INSERT OR REPLACE INTO email_limits VALUES (?, ?, ?)")
      .run(key, r && r.until > now ? r.count + 1 : 1, r && r.until > now ? r.until : now + window);
  }
  async begin(body: unknown, ip: string) {
    this.ready();
    const raw = obj(body, "body").email;
    if (typeof raw !== "string" || raw.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim()))
      throw new HttpError(400, "Enter a valid email address.");
    const email = raw.trim().toLowerCase();
    const key = this.mac(`email:${email}`);
    this.limit(this.mac(`request-ip:${ip}`), 10, 3_600_000);
    this.limit(`request:${key}`, 5, 3_600_000);
    this.limit(`cooldown:${key}`, 1, 60_000);
    this.limit("delivery-global", 100, 3_600_000);
    const id = randomBytes(32).toString("hex"),
      code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const now = this.now();
    this.db.prepare("DELETE FROM email_challenges WHERE expires <= ? OR email = ?").run(now, key);
    this.db.prepare("DELETE FROM email_sessions WHERE expires <= ?").run(now);
    this.db.prepare("DELETE FROM email_limits WHERE until <= ?").run(now);
    this.db
      .prepare("INSERT INTO email_challenges (id, email, code, expires) VALUES (?, ?, ?, ?)")
      .run(id, key, this.mac(`code:${id}:${code}`), now + 600_000);
    try {
      await this.deliver(email, code);
    } catch (err) {
      this.db.prepare("DELETE FROM email_challenges WHERE id = ?").run(id);
      throw err;
    }
    // Same response whether or not the address already has an account.
    return { challenge: id, expiresIn: 600 };
  }
  verify(body: unknown, ip: string) {
    this.ready();
    this.limit(this.mac(`verify-ip:${ip}`), 30, 600_000);
    const b = obj(body, "body");
    if (
      typeof b.challenge !== "string" ||
      !/^[a-f0-9]{64}$/.test(b.challenge) ||
      typeof b.code !== "string" ||
      !/^\d{6}$/.test(b.code)
    )
      throw invalid();
    const r = this.db
      .prepare("SELECT email, code, expires, attempts FROM email_challenges WHERE id = ?")
      .get(b.challenge) as Challenge | undefined;
    if (!r || r.expires <= this.now() || r.attempts >= 5) throw invalid();
    this.db.prepare("UPDATE email_challenges SET attempts = attempts + 1 WHERE id = ?").run(b.challenge);
    if (
      !timingSafeEqual(
        Buffer.from(r.code, "hex"),
        Buffer.from(this.mac(`code:${b.challenge}:${b.code}`), "hex"),
      )
    )
      throw invalid();
    this.db.prepare("DELETE FROM email_challenges WHERE id = ?").run(b.challenge);
    const saved = this.db.prepare("SELECT envelope FROM email_vaults WHERE email = ?").get(r.email) as
      { envelope: string } | undefined;
    if (saved) return { envelope: JSON.parse(saved.envelope) as Envelope, token: null };
    const token = randomBytes(32).toString("hex");
    this.db
      .prepare("INSERT INTO email_sessions VALUES (?, ?, ?)")
      .run(hash(token), r.email, this.now() + 900_000);
    return { envelope: null, token };
  }
  save(body: unknown) {
    this.ready();
    const b = obj(body, "body");
    if (typeof b.token !== "string" || !/^[a-f0-9]{64}$/.test(b.token))
      throw new HttpError(401, "Verify your email first.");
    const id = hash(b.token);
    const r = this.db.prepare("SELECT email, expires FROM email_sessions WHERE id = ?").get(id) as
      { email: string; expires: number } | undefined;
    if (!r || r.expires <= this.now()) throw new HttpError(401, "Email verification expired. Start again.");
    const envelope = envelopeOf(b.envelope);
    // A second signup must never replace an existing account's only encrypted recovery copy.
    const result = this.db
      .prepare("INSERT OR IGNORE INTO email_vaults VALUES (?, ?, ?)")
      .run(r.email, JSON.stringify(envelope), this.now());
    this.db.prepare("DELETE FROM email_sessions WHERE id = ?").run(id);
    if (!result.changes) throw new HttpError(409, "This email already has a wallet. Sign in to it instead.");
    return { saved: true };
  }
  routes(): Record<string, Handler> {
    return {
      "GET /auth/email": () => ({ enabled: this.enabled }),
      "POST /auth/email/start": ({ body, ip }) => this.begin(body, ip),
      "POST /auth/email/verify": ({ body, ip }) => this.verify(body, ip),
      "POST /auth/email/vault": ({ body }) => this.save(body),
    };
  }
}
