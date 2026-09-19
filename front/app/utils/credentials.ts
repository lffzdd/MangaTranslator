import type { CredentialBinding, CredentialHandle } from "@/types";
import { managedKeyProviders, needsManagedKey, type ManagedKeyProvider } from "@/config";

/**
 * The engine mints a handle for exactly one provider and refuses to use it for
 * another (server/credentials.py). Mirroring that rule on the client means a
 * mismatched credential can never be sent: callers get `null` and must pick a
 * key for the provider they actually selected.
 */
const PROVIDER_ALIASES: Record<string, string> = { openai: "chatgpt" };

export function normalizeProvider(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  return PROVIDER_ALIASES[normalized] ?? normalized;
}

function isCredentialBinding(value: unknown): value is CredentialBinding {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.profileId === "string" &&
    typeof candidate.provider === "string" &&
    typeof candidate.label === "string" &&
    typeof candidate.handle === "string"
  );
}

function requireBinding(binding: CredentialBinding | null): CredentialBinding | null {
  if (binding === null) return null;
  if (!isCredentialBinding(binding)) {
    throw new TypeError("expected a credential binding");
  }
  return binding;
}

export function isBindingFor(binding: CredentialBinding | null, provider: string): binding is CredentialBinding {
  const resolved = requireBinding(binding);
  if (!resolved) return false;
  return normalizeProvider(resolved.provider) === normalizeProvider(provider);
}

/** The handle to send with a job for `provider`, or null when nothing is bound for it. */
export function credentialFor(binding: CredentialBinding | null, provider: string): CredentialHandle | null {
  return isBindingFor(binding, provider) ? binding.handle : null;
}

/** The binding as-is when it belongs to `provider`, otherwise null. */
export function activeBindingFor(binding: CredentialBinding | null, provider: string): CredentialBinding | null {
  return isBindingFor(binding, provider) ? binding : null;
}

/**
 * Providers to ask the host about when re-mounting a persisted selection: the
 * current engine first, then the other providers the host can store keys for.
 * The current engine may not be the one the selection belongs to, because
 * switching engines keeps the preference.
 */
export function providerSearchOrder(translator: string): ManagedKeyProvider[] {
  if (!needsManagedKey(translator)) return [...managedKeyProviders];
  return [translator, ...managedKeyProviders.filter((provider) => provider !== translator)];
}
