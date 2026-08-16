import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const BASE_URL = "https://api.commandcode.ai";
const TIMEOUT_MS = 10_000;
const RAW_PREVIEW = 280;

/** Known monthly credit allowances. Caps on rolling windows come from the API. */
const MONTHLY_ALLOWANCE: Record<string, number> = {
	"individual-go": 10,
	"individual-goat": 70,
	"individual-pro": 80,
	"individual-max": 150,
	"individual-max-10x": 150,
	"individual-max-20x": 300,
};

type WindowUsage = {
	used: number;
	cap: number;
	exceeded: boolean;
	resetAt: number;
};

type CreditsSnapshot = {
	monthlyCredits: number;
	purchasedCredits: number;
	freeCredits: number;
	belowThreshold: boolean;
	limited: boolean;
	fiveHour?: WindowUsage;
	weekly?: WindowUsage;
};

type SubscriptionSnapshot = {
	planId?: string;
	status?: string;
	currentPeriodEnd?: string;
};

type FetchResult =
	| { ok: true; data: unknown }
	| { ok: false; error: string; status?: number; raw?: string };

function asFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseWindow(value: unknown): WindowUsage | undefined {
	if (!value || typeof value !== "object") return undefined;
	const row = value as Record<string, unknown>;
	const used = asFiniteNumber(row.used);
	const cap = asFiniteNumber(row.cap);
	const resetAt = asFiniteNumber(row.resetAt);
	if (used === undefined || cap === undefined || resetAt === undefined) return undefined;
	return { used, cap, exceeded: row.exceeded === true, resetAt };
}

export function parseCredits(data: unknown): CreditsSnapshot | undefined {
	if (!data || typeof data !== "object") return undefined;
	const root = data as Record<string, unknown>;
	if (!root.credits || typeof root.credits !== "object") return undefined;
	const credits = root.credits as Record<string, unknown>;
	const monthlyCredits = asFiniteNumber(credits.monthlyCredits);
	if (monthlyCredits === undefined) return undefined;

	const windows =
		root.windowLimits && typeof root.windowLimits === "object"
			? (root.windowLimits as Record<string, unknown>)
			: undefined;

	return {
		monthlyCredits,
		purchasedCredits: asFiniteNumber(credits.purchasedCredits) ?? 0,
		freeCredits: asFiniteNumber(credits.freeCredits) ?? 0,
		belowThreshold: credits.belowThreshold === true,
		limited: windows?.limited === true,
		fiveHour: windows ? parseWindow(windows.fiveHour) : undefined,
		weekly: windows ? parseWindow(windows.weekly) : undefined,
	};
}

export function parseSubscription(data: unknown): SubscriptionSnapshot | undefined {
	if (!data || typeof data !== "object") return undefined;
	const root = data as Record<string, unknown>;
	if (!root.data || typeof root.data !== "object") return undefined;
	const row = root.data as Record<string, unknown>;
	const planId = typeof row.planId === "string" ? row.planId : undefined;
	const status = typeof row.status === "string" ? row.status : undefined;
	const currentPeriodEnd = typeof row.currentPeriodEnd === "string" ? row.currentPeriodEnd : undefined;
	if (!planId && !status && !currentPeriodEnd) return undefined;
	return { planId, status, currentPeriodEnd };
}

function usd(amount: number, compact = false): string {
	if (compact && Number.isInteger(amount)) return `$${amount}`;
	return `$${amount.toFixed(2)}`;
}

function formatReset(resetAt: number): string {
	return new Date(resetAt).toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

function formatCycleEnd(iso: string): string {
	return new Date(iso).toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
}

function formatWindow(label: string, window: WindowUsage): string {
	const reset = formatReset(window.resetAt);
	const suffix = window.exceeded ? "exceeded, reset" : "reset";
	return `${label.padEnd(7)}  ${usd(window.used)} / ${usd(window.cap, true)}    ${suffix} ${reset}`;
}

export function formatReport(
	credits: CreditsSnapshot,
	subscription: SubscriptionSnapshot | undefined,
	subscriptionError: string | undefined,
): string {
	const lines: string[] = [];
	const headerBits = ["Command Code", subscription?.planId];
	if (subscription?.status && subscription.status !== "active") {
		headerBits.push(`(${subscription.status})`);
	}
	lines.push(headerBits.filter(Boolean).join("  "));

	const monthlyCap = subscription?.planId ? MONTHLY_ALLOWANCE[subscription.planId] : undefined;
	const month =
		monthlyCap !== undefined
			? `${usd(credits.monthlyCredits)} / ${usd(monthlyCap, true)} left`
			: `${usd(credits.monthlyCredits)} left`;
	lines.push(`${"Month".padEnd(7)}  ${month}`);

	if (credits.purchasedCredits > 0 || credits.freeCredits > 0) {
		const extras: string[] = [];
		if (credits.purchasedCredits > 0) extras.push(`${usd(credits.purchasedCredits)} purchased`);
		if (credits.freeCredits > 0) extras.push(`${usd(credits.freeCredits)} free`);
		lines.push(`${"Extra".padEnd(7)}  ${extras.join(" + ")}`);
	}

	if (credits.limited) {
		if (credits.fiveHour) lines.push(formatWindow("5-hour", credits.fiveHour));
		if (credits.weekly) lines.push(formatWindow("Week", credits.weekly));
	}

	if (subscription?.currentPeriodEnd) {
		lines.push(`${"Cycle".padEnd(7)}  ends ${formatCycleEnd(subscription.currentPeriodEnd)}`);
	} else if (subscriptionError) {
		lines.push(`${"Cycle".padEnd(7)}  unavailable (${subscriptionError})`);
	}

	return lines.join("\n");
}

function previewRaw(raw: string | undefined): string {
	if (!raw) return "";
	const compact = raw.replace(/\s+/g, " ").trim();
	if (compact.length <= RAW_PREVIEW) return compact;
	return `${compact.slice(0, RAW_PREVIEW)}…`;
}

async function getJson(path: string, apiKey: string): Promise<FetchResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	try {
		const response = await fetch(`${BASE_URL}${path}`, {
			headers: {
				Authorization: `Bearer ${apiKey}`,
				Accept: "application/json",
			},
			signal: controller.signal,
		});
		const raw = await response.text();
		if (response.status === 401) {
			return { ok: false, error: "Unauthorized. Check the Command Code API key.", status: 401, raw };
		}
		if (response.status === 429) {
			return { ok: false, error: "Rate limited. Try again later.", status: 429, raw };
		}
		if (response.status >= 500) {
			return {
				ok: false,
				error: `Command Code billing API unavailable (HTTP ${response.status}).`,
				status: response.status,
				raw,
			};
		}
		if (!response.ok) {
			return {
				ok: false,
				error: `Command Code billing API failed (HTTP ${response.status}).`,
				status: response.status,
				raw,
			};
		}
		try {
			return { ok: true, data: JSON.parse(raw) };
		} catch {
			return { ok: false, error: "Billing API returned non-JSON.", raw };
		}
	} catch (error) {
		if (error instanceof Error && error.name === "AbortError") {
			return { ok: false, error: "Command Code billing API timed out." };
		}
		return { ok: false, error: "Command Code billing API request failed." };
	} finally {
		clearTimeout(timer);
	}
}

async function resolveApiKey(ctx: ExtensionCommandContext): Promise<string | undefined> {
	const fromRegistry = await ctx.modelRegistry.getApiKeyForProvider("commandcode");
	if (fromRegistry) return fromRegistry;
	const fromEnv = process.env.COMMANDCODE_API_KEY;
	return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
}

async function runUsage(_args: string, ctx: ExtensionCommandContext): Promise<void> {
	const apiKey = await resolveApiKey(ctx);
	if (!apiKey) {
		ctx.ui.notify(
			"No Command Code API key. Add a commandcode api_key entry to ~/.pi/agent/auth.json, or set COMMANDCODE_API_KEY.",
			"error",
		);
		return;
	}

	const [creditsResult, subscriptionResult] = await Promise.all([
		getJson("/alpha/billing/credits", apiKey),
		getJson("/alpha/billing/subscriptions", apiKey),
	]);

	if (!creditsResult.ok) {
		ctx.ui.notify(creditsResult.error, "error");
		return;
	}

	const credits = parseCredits(creditsResult.data);
	if (!credits) {
		const snippet = previewRaw(JSON.stringify(creditsResult.data));
		ctx.ui.notify(`Billing API changed shape. ${snippet}`.trim(), "error");
		return;
	}

	let subscription: SubscriptionSnapshot | undefined;
	let subscriptionError: string | undefined;
	if (subscriptionResult.ok) {
		subscription = parseSubscription(subscriptionResult.data);
		if (!subscription) subscriptionError = "changed shape";
	} else {
		subscriptionError = subscriptionResult.error;
	}

	const report = formatReport(credits, subscription, subscriptionError);
	const kind = credits.belowThreshold || credits.fiveHour?.exceeded || credits.weekly?.exceeded ? "warning" : "info";
	ctx.ui.notify(report, kind);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("cc-usage", {
		description: "Show Command Code plan credits and usage limits",
		handler: runUsage,
	});
}
