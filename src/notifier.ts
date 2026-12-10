import { command } from "./command.ts";
import type { Store } from "./store.ts";

export const severities = ["info", "warning", "critical"] as const;
export type Severity = typeof severities[number];
export interface Notice { key: string; severity: Severity; text: string; card?: Record<string, unknown> }
export interface NotificationPolicy {
  enabled: boolean;
  minimum: Severity;
  retrySeconds: number;
  maxAttempts: number;
  destinations: { type: "line"; argv: string[] }[];
}
interface Delivery {
  notice: Notice;
  argv: string[];
  attempts: number;
  next: number;
  status: "queued" | "sending" | "sent" | "failed";
}

export class Notifier {
  store: Store;
  cwd: string;
  constructor(store: Store, cwd: string) { this.store = store; this.cwd = cwd; }

  enqueue(scope: string, policy: NotificationPolicy | undefined, notice: Notice, clock = Date.now()) {
    if (!policy?.enabled || severities.indexOf(notice.severity) < severities.indexOf(policy.minimum)) return [];
    return this.store.atomic(() => policy.destinations.map(({ type, argv }, index) => {
      const key = "notice/" + scope + "/" + type + "/" + index + "/" + notice.key;
      if (!this.store.get<Delivery>(key)) {
        this.store.set<Delivery>(key, { notice, argv, attempts: 0, next: clock, status: "queued" });
      }
      return key;
    }));
  }

  async drain(scope: string, policy: NotificationPolicy | undefined, now = Date.now()) {
    if (!policy?.enabled) return;
    let delivered = 0;
    const queue = this.store.entries<Delivery>("notice/" + scope + "/").sort(([, a], [, b]) =>
      severities.indexOf(b.notice.severity) - severities.indexOf(a.notice.severity) || a.next - b.next);
    for (const [key] of queue) {
      if (delivered >= 3) return;
      const delivery = this.store.atomic(() => {
        const entry = this.store.get<Delivery>(key);
        if (!entry || entry.next > now || entry.status === "sent" || entry.status === "failed") return;
        if (entry.attempts >= policy.maxAttempts) {
          this.store.set<Delivery>(key, { ...entry, status: "failed" });
          return;
        }
        const attempts = entry.attempts + 1;
        const next = now + Math.max(60, Math.min(3600, policy.retrySeconds * 2 ** (attempts - 1))) * 1000;
        const claimed: Delivery = { ...entry, attempts, next, status: "sending" };
        this.store.set(key, claimed);
        return claimed;
      });
      if (!delivery) continue;
      delivered += 1;
      const result = await command(delivery.argv, delivery.notice, this.cwd);
      // Competing invocations share the claim. A crashed sender may be retried after the claim expires.
      this.store.set<Delivery>(key, { ...delivery,
        status: result.code === 0 ? "sent" : delivery.attempts >= policy.maxAttempts ? "failed" : "queued" });
    }
  }

  sent(keys: string[]) {
    return keys.length > 0 && keys.every(key => this.store.get<Delivery>(key)?.status === "sent");
  }
}
