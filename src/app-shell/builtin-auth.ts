import { createModels } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";

/** Use Pi's offline checks, including multi-variable and file-based providers. */
export async function configuredBuiltins(stored: Set<string>): Promise<string[]> {
  const models = createModels();
  for (const provider of builtinProviders()) {
    if (!stored.has(provider.id)) models.setProvider(provider);
  }
  const checks = await Promise.all(models.getProviders().map(async ({ id }) =>
    await models.checkAuth(id) ? id : undefined,
  ));
  return checks.filter((id): id is string => id !== undefined).sort();
}
