import { needsManagedKey } from "@/config";
import type { CredentialHandle } from "@/types";
import { activateKeyProfile, listKeyProfiles } from "@/utils/backend";

/**
 * Handles for the translators of a queue taken up again: the engine forgets
 * credentials when it closes. The key in use comes first; without one, a
 * translator's only saved key is taken. With several to choose from it is
 * reported as missing rather than guessed, since the choice decides who pays.
 */
export async function credentialsForTranslators(
  translators: string[],
  current: (translator: string) => CredentialHandle | null,
): Promise<{ handles: Record<string, CredentialHandle>; missing: string[] }> {
  const handles: Record<string, CredentialHandle> = {};
  const missing: string[] = [];
  for (const translator of new Set(translators)) {
    if (!needsManagedKey(translator)) continue;
    const inUse = current(translator);
    if (inUse) {
      handles[translator] = inUse;
      continue;
    }
    const profiles = await listKeyProfiles(translator);
    if (profiles.length === 1) handles[translator] = await activateKeyProfile(profiles[0].id);
    else missing.push(translator);
  }
  return { handles, missing };
}
